/**
 * File browser API (SPEC §14.1, task 167): `GET /projects/:id/files/{tree,read,search,diff}`, read-only, owner and
 * project controllers. A `run` query browses that run's live worktree on its node (uncommitted changes included);
 * otherwise a `ref` (default: the repo's default branch) of the repo mirror on a node — the node of the project's
 * latest run first, then any other connected node of protocol ≥ 13 that has a copy.
 */
import {
  FilesDiff,
  FilesRead,
  FilesSearch,
  FilesTree,
  routes,
  type FilesOp,
  type FilesQuery,
  type FilesRequest,
  type Project,
} from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { FILES_PROTOCOL, type NodeService } from '../nodes/index.js';
import { registerRoute, type RegisterDeps } from './register.js';

const ACTIVE = new Set(['starting', 'running']);
const SCHEMA = { tree: FilesTree, read: FilesRead, search: FilesSearch, diff: FilesDiff } as const;

type Repos = Pick<Repositories, 'projects' | 'repos' | 'runs' | 'nodes'>;
type Nodes = Pick<NodeService, 'files' | 'protocolOf'>;

export async function browseFiles(
  repos: Repos,
  nodes: Nodes,
  projectRef: string,
  op: FilesOp,
  query: FilesQuery,
): Promise<unknown> {
  const project = repos.projects.resolve(projectRef) as Project | undefined;
  if (!project) throw HttpError.notFound('project not found');
  const projectRepos = repos.repos.list(project.id);
  const repo = query.repo
    ? projectRepos.find((r) => r.name === query.repo)
    : projectRepos.find((r) => r.role === 'workspace');
  if (!repo) throw HttpError.notFound(query.repo ? `repo ${query.repo} not found` : 'the project has no repos');
  if (op === 'read' && !query.path) throw new HttpError(400, 'validation_failed', 'path is required');
  if (op === 'search' && !query.q) throw new HttpError(400, 'validation_failed', 'q is required');
  if (query.run && query.ref) throw new HttpError(400, 'validation_failed', 'give either ref or run, not both');

  const base: Omit<FilesRequest, 'source'> = {
    op,
    project_slug: project.slug,
    repo: { name: repo.name, path: repo.path },
    ...(query.path !== undefined ? { path: query.path } : {}),
    ...(query.q !== undefined ? { query: query.q } : {}),
  };
  const parse = (result: unknown) => {
    const parsed = SCHEMA[op].safeParse(result);
    if (!parsed.success) throw new HttpError(502, 'unavailable', 'the node sent an invalid file browser answer');
    return parsed.data;
  };

  if (query.run) {
    const run = repos.runs.get(query.run);
    if (!run || run.project_id !== project.id) throw HttpError.notFound('run not found');
    if (!ACTIVE.has(run.status) || !run.node_id) {
      throw HttpError.conflict(
        `run ${run.id} is ${run.status}: its worktree is gone; browse its branch with ref=vibem/run-${run.id}`,
        { reason: 'run_not_active' },
      );
    }
    const request: FilesRequest = {
      ...base,
      ...(query.base ? { base: query.base } : {}),
      source: { session: run.id },
    };
    return parse(await nodes.files(run.node_id, request));
  }

  const request: FilesRequest = {
    ...base,
    ...(op === 'diff' ? { base: query.base ?? repo.merge_to } : {}),
    source: { ref: query.ref ?? repo.default_branch },
  };
  // Nodes with a mirror: the node of the latest run of the project first, then every other capable node.
  const latest = repos.runs
    .list({ project_id: project.id })
    .filter((r) => r.node_id)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0]?.node_id;
  const candidates = [...new Set([...(latest ? [latest] : []), ...repos.nodes.list().map((n) => n.id)])].filter(
    (id) => (nodes.protocolOf(id) ?? 0) >= FILES_PROTOCOL,
  );
  if (candidates.length === 0) {
    throw HttpError.conflict(`no connected node of protocol ${FILES_PROTOCOL} or later can browse files`, {
      reason: 'node_unavailable',
    });
  }
  let missing: HttpError | null = null;
  for (const nodeId of candidates) {
    try {
      return parse(await nodes.files(nodeId, request));
    } catch (err) {
      // "no copy of the repo here" → try the next node; anything else (unknown ref, bad path) is the answer.
      if (err instanceof HttpError && err.statusCode === 404 && /no copy of/.test(err.message)) {
        missing = err;
        continue;
      }
      throw err;
    }
  }
  throw missing ?? HttpError.notFound('no node has a copy of the repo');
}

export function registerFileRoutes(api: FastifyInstance, deps: RegisterDeps & { repos: Repos }, nodes: Nodes): void {
  const ops: [FilesOp, (typeof routes)['getFilesTree' | 'getFilesRead' | 'getFilesSearch' | 'getFilesDiff']][] = [
    ['tree', routes.getFilesTree],
    ['read', routes.getFilesRead],
    ['search', routes.getFilesSearch],
    ['diff', routes.getFilesDiff],
  ];
  for (const [op, route] of ops) {
    registerRoute(
      api,
      route,
      deps,
      ({ params, query }) => browseFiles(deps.repos, nodes, params.id, op, query as FilesQuery) as never,
    );
  }
}
