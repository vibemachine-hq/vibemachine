/**
 * File browser API (SPEC §14.1, task 167): `GET /projects/:id/files/{tree,read,search,diff}`, read-only, owner and
 * project controllers. A `run` query browses that run's live worktree on its node (uncommitted changes included);
 * otherwise a `ref` (default: the repo's default branch) of a node's browse copy of the repo (refreshed after its pushes,
 * VM-955) — the node of the project's latest run first, then any other connected node of protocol ≥ 13 that has a copy.
 */
import {
  FILES_DOWNLOAD_MAX_BYTES,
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
import type { Repo } from '@vibem/shared';
import { repoGit, type ProjectGit } from '../git/providers.js';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import { gitLsRemote, type LsRemote, type RemoteHeads } from '../git/poll.js';
import { repoCredential } from '../git/remote-creds.js';
import { FILES_PROTOCOL, type NodeService } from '../nodes/index.js';
import { registerRoute, type RegisterDeps } from './register.js';

const ACTIVE = new Set(['starting', 'running']);
const SCHEMA = { tree: FilesTree, read: FilesRead, search: FilesSearch, diff: FilesDiff } as const;

type Repos = Pick<Repositories, 'projects' | 'repos' | 'runs' | 'nodes'>;
type Nodes = Pick<NodeService, 'files' | 'protocolOf'>;

/** How the master reads a repo's branch heads for the staleness hint of ref mode (task 325). */
export interface RemoteHeadDeps {
  lsRemote?: LsRemote;
  /**
   * The provider of the repo's project (task 411): its own git identity (built-in git, Gitea) reads repos with provider
   * access and no credential of their own.
   */
  gitFor?: Pick<ProjectGit, 'forProject' | 'forRepo'>;
  vault?: { get(name: string): unknown; reveal(name: string): string };
  now?: () => number;
}

const HEADS_TTL_MS = 60_000;

/**
 * Branch heads per repo remote, cached for a minute (also failures, so a dead remote costs one ls-remote a minute).
 * Only http(s) remotes; ssh remotes would need the deploy key on the master and are skipped.
 */
export class RemoteHeadCache {
  private readonly cache = new Map<string, { at: number; heads: Promise<RemoteHeads | null> }>();
  constructor(private readonly deps: RemoteHeadDeps) {}

  async head(repo: Repo, branch: string): Promise<{ branch: string; sha: string; checked_at: string } | undefined> {
    if (!/^https?:\/\//i.test(repo.remote)) return undefined;
    const now = (this.deps.now ?? Date.now)();
    const key = `${repo.id}|${repo.remote}|${repo.credential ?? ''}`;
    let hit = this.cache.get(key);
    if (!hit || now - hit.at > HEADS_TTL_MS) {
      hit = { at: now, heads: this.list(repo).catch(() => null) };
      this.cache.set(key, hit);
      if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value!);
    }
    const heads = await hit.heads;
    const sha = heads?.[branch];
    return sha ? { branch, sha, checked_at: new Date(hit.at).toISOString() } : undefined;
  }

  private async list(repo: Repo): Promise<RemoteHeads> {
    const { vault } = this.deps;
    const credential = await repoCredential(repo, {
      reveal: (name) => (vault?.get(name) ? vault.reveal(name) : null),
      provider: () => this.deps.gitFor && repoGit(this.deps.gitFor, repo).gitCredential?.(),
    });
    return (this.deps.lsRemote ?? gitLsRemote)(repo.remote, credential ?? { username: '', password: '' });
  }
}

/** A plain branch name the remote can have (not a sha, tag path or `origin/…`). */
function branchOf(ref: string, repo: Repo): string | null {
  if (/^[0-9a-f]{7,40}$/i.test(ref) || ref.startsWith('refs/') || ref.includes('..')) return null;
  return ref.replace(/^origin\//, '') || repo.default_branch;
}

export async function browseFiles(
  repos: Repos,
  nodes: Nodes,
  projectRef: string,
  op: FilesOp,
  query: FilesQuery,
  heads?: RemoteHeadCache,
  /** read: the file's bytes for `GET /files/raw` (VM-692). */
  download = false,
): Promise<unknown> {
  const project = repos.projects.resolve(projectRef) as Project | undefined;
  if (!project) throw HttpError.notFound('project not found');
  const projectRepos = repos.repos.list(project.id);
  // Without a name: the workspace repo, else the first repo of any role — the same default the Files pane shows (VM-694).
  const repo = query.repo
    ? projectRepos.find((r) => r.name === query.repo)
    : (projectRepos.find((r) => r.role === 'workspace') ?? projectRepos[0]);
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
    ...(download && op === 'read' ? { download: true } : {}),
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
  // Nodes with a browse copy: the node of the latest run of the project first, then every other capable node.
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
  // Ref-mode trees carry the remote's branch head so the UI can flag a stale node copy (task 325).
  const ref = query.ref ?? repo.default_branch;
  const branch = op === 'tree' && heads ? branchOf(ref, repo) : null;
  const remoteHead = branch ? heads!.head(repo, branch) : Promise.resolve(undefined);
  let missing: HttpError | null = null;
  for (const nodeId of candidates) {
    try {
      const result = parse(await nodes.files(nodeId, request));
      if (op === 'tree') {
        const head = await remoteHead;
        if (head) return { ...(result as FilesTree), remote_head: head };
      }
      return result;
    } catch (err) {
      // "no copy of the repo here" → try the next node; anything else (unknown ref, bad path) is the answer.
      if (err instanceof HttpError && err.statusCode === 404 && /no copy of/.test(err.message)) {
        missing = err;
        continue;
      }
      throw err;
    }
  }
  // An empty tree, not a 404 (task 451): the Files pane has nothing to show yet, which is not an error.
  if (op === 'tree') return { commit: '', entries: [], truncated: false, no_copy: true };
  throw missing ?? HttpError.notFound('no node has a copy of the repo');
}

/**
 * `GET /files/raw` (VM-692): the file's bytes, from a `download` read on the node. A node before VM-692 answers a
 * normal read — its text and images still download; a binary or too-large file then has no content (409, update the
 * node). Files above the download limit: 413.
 */
export async function downloadFile(
  repos: Repos,
  nodes: Nodes,
  projectRef: string,
  query: FilesQuery,
): Promise<{ name: string; mime: string; bytes: Buffer }> {
  const file = (await browseFiles(repos, nodes, projectRef, 'read', query, undefined, true)) as FilesRead;
  const name = file.path.split('/').pop() || 'file';
  if (file.content === null) {
    if (file.size > FILES_DOWNLOAD_MAX_BYTES) {
      throw new HttpError(413, 'bad_request', file.hint ?? `${name} is too large to download`, {
        reason: 'too_large',
      });
    }
    throw HttpError.conflict(`the node holding ${name} is too old to download files: update it`, {
      reason: 'node_unsupported',
    });
  }
  const bytes = Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8');
  return { name, mime: file.mime, bytes };
}

/** `attachment; filename="…"` (or `inline`) with an ASCII fallback and the UTF-8 name (RFC 6266). */
export function attachmentHeader(name: string, disposition: 'attachment' | 'inline' = 'attachment'): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export function registerFileRoutes(
  api: FastifyInstance,
  deps: RegisterDeps & { repos: Repos },
  nodes: Nodes,
  remote?: RemoteHeadDeps,
): void {
  const heads = remote ? new RemoteHeadCache(remote) : undefined;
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
      ({ params, query }) => browseFiles(deps.repos, nodes, params.id, op, query as FilesQuery, heads) as never,
    );
  }
  registerRoute(api, routes.getFilesRaw, deps, async ({ params, query, reply }) => {
    const file = await downloadFile(deps.repos, nodes, params.id, query as FilesQuery);
    // Always an attachment, never rendered on the master's origin (repo HTML/SVG could carry scripts).
    reply
      .type(file.mime)
      .header('content-length', file.bytes.length)
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "sandbox; default-src 'none'")
      .header('cache-control', 'private, no-store')
      .header('content-disposition', attachmentHeader(file.name));
    return reply.send(file.bytes) as never;
  });
}
