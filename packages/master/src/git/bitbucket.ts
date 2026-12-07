/**
 * Bitbucket Cloud implementation of {@link GitProvider} over the REST API 2.0 (task VM-1160, part of VM-832). Project
 * repos live in a **workspace** (the provider owner, required) and are addressed as `<workspace>/<slug>`.
 *
 * Credentials: an Atlassian API token or a (legacy) app password with the account's user name (HTTP Basic), or a
 * workspace/project/repository access token (Bearer). Over git the master and nodes use the same credential: user
 * name `x-token-auth` for an access token, `x-bitbucket-api-token-auth` for an API token (a Basic user that is an
 * e-mail address), else the account's user name (app passwords).
 *
 * Files are committed through `POST /src` (one commit, also into an empty repo). Like GitHub, no per-run tokens are
 * minted (`scopedTokens` false). Branch restrictions and server-side merges (VM-1161) and webhooks (VM-1162) come
 * later: until then `branchProtection`/`merge` are off and pull requests and pushes are polled.
 */
import type { FetchLike } from './fetch.js';
import { fetchFailure } from './fetch.js';
import {
  blobSha,
  DEFAULT_AUTHOR,
  enc,
  encPath,
  jsonRequest,
  providerBaseUrl,
  serverMessage,
  stripQuery,
  type JsonResponse,
} from './provider-http.js';
import {
  GitProviderError,
  pullListLimit,
  type CommitFilesInput,
  type CommitFilesResult,
  type CreateRepoInput,
  type GitProvider,
  type GitProviderStatus,
  type ListPullRequestsOptions,
  type OpenPullRequestInput,
  type ProviderComment,
  type PullRequestInfo,
  type ReadFileInput,
  type RemoteRepo,
  type RepoFile,
  type ScopedToken,
  type SeedFile,
  type SeedInput,
} from './provider.js';

export const BITBUCKET_API = 'https://api.bitbucket.org/2.0';

export interface BitbucketProviderOptions {
  /** Web URL; only Bitbucket Cloud (`https://bitbucket.org`, the default) is supported. */
  url?: string;
  /** The workspace that owns project repos (its slug). */
  workspace: string;
  /** Basic auth user (account user name or e-mail with an API token); absent = the token is a Bearer access token. */
  username?: string;
  /** The token or app password, read on every call (it lives in the vault and may be rotated). */
  token: () => string | undefined;
  /** User name for git over https instead of the derived one. */
  gitUsername?: string;
  fetch?: FetchLike;
  /** Per-request timeout (default 15 s). */
  timeoutMs?: number;
}

/** What Bitbucket Cloud cannot do (yet) here, shown by `check()`. */
export const BITBUCKET_DEGRADED = [
  "No per-run tokens: nodes clone and push with this credential; runs fetch through the master's read-only git proxy.",
  'Branch restrictions and server-side merges are not supported yet (VM-1161): merges run on the node.',
  'No webhooks yet (VM-1162): pull requests are polled every git.poll_minutes.',
];

interface BbRepo {
  slug: string;
  name?: string;
  full_name: string;
  is_private?: boolean;
  mainbranch?: { name?: string } | null;
  size?: number;
  links?: { html?: { href?: string }; clone?: { name?: string; href?: string }[] };
  workspace?: { slug?: string };
}

interface BbPull {
  id: number;
  title: string;
  state: string;
  links?: { html?: { href?: string } };
  source?: { branch?: { name?: string } };
  destination?: { branch?: { name?: string } };
  merge_commit?: { hash?: string } | null;
  participants?: {
    user?: { uuid?: string; nickname?: string; display_name?: string };
    state?: string | null;
    approved?: boolean;
    participated_on?: string | null;
  }[];
}

interface BbComment {
  id: number;
  content?: { raw?: string };
  user?: { nickname?: string; display_name?: string };
  inline?: { path?: string } | null;
  links?: { html?: { href?: string } };
  created_on?: string;
  deleted?: boolean;
}

interface Page<T> {
  values?: T[];
  next?: string;
}

interface Opts {
  body?: unknown;
  allow?: number[];
}

export class BitbucketProvider implements GitProvider {
  readonly name = 'bitbucket';
  readonly capabilities = {
    repos: true,
    scopedTokens: false,
    pullRequests: true,
    branchProtection: false,
    merge: false,
  };
  readonly url: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly workspace: string;

  constructor(private readonly opts: BitbucketProviderOptions) {
    const parsed = providerBaseUrl('Bitbucket', opts.url || 'https://bitbucket.org');
    const host = parsed.hostname.toLowerCase();
    if (host !== 'bitbucket.org' && host !== 'www.bitbucket.org') {
      throw new GitProviderError('invalid', 'only Bitbucket Cloud (https://bitbucket.org) is supported');
    }
    this.url = 'https://bitbucket.org';
    this.workspace = opts.workspace.trim();
    if (!this.workspace) throw new GitProviderError('invalid', 'Bitbucket needs the workspace (setting owner)');
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  async check(): Promise<GitProviderStatus> {
    const status: GitProviderStatus = { kind: 'bitbucket', ok: false, url: this.url };
    try {
      const ws = await this.request<{ slug?: string }>('GET', `/workspaces/${enc(this.workspace)}`, { allow: [404] });
      if (ws.status === 404) {
        throw new GitProviderError('not_found', `Bitbucket workspace "${this.workspace}" does not exist`, 404);
      }
      status.owner = ws.body?.slug ?? this.workspace;
      status.degraded = [...BITBUCKET_DEGRADED];
      status.ok = true;
    } catch (err) {
      status.error = err instanceof Error ? err.message : String(err);
    }
    return status;
  }

  gitCredential(): Promise<{ username: string; password: string } | null> {
    const token = this.opts.token();
    if (!token) return Promise.resolve(null);
    const user = this.opts.username;
    const username =
      this.opts.gitUsername ?? (!user ? 'x-token-auth' : user.includes('@') ? 'x-bitbucket-api-token-auth' : user);
    return Promise.resolve({ username, password: token });
  }

  // ── repos ──────────────────────────────────────────────────────────────────

  async createRepo(input: CreateRepoInput): Promise<RemoteRepo> {
    const res = await this.request<BbRepo>('POST', this.repoPath(input.name), {
      body: {
        scm: 'git',
        name: input.name,
        description: input.description ?? '',
        is_private: input.private ?? true,
      },
      allow: [400],
    });
    if (res.status === 400) {
      const msg = serverMessage(res.body);
      if (/already exists/i.test(msg)) {
        throw new GitProviderError('exists', `repo ${this.workspace}/${input.name} already exists`, 409);
      }
      throw new GitProviderError('invalid', `Bitbucket rejected the repo${msg}`, 400);
    }
    const branch = input.defaultBranch ?? 'main';
    if (input.autoInit) {
      await this.commit(
        {
          repo: input.name,
          files: [{ path: 'README.md', content: `# ${input.name}\n` }],
          message: 'Initial commit',
          branch,
        },
        false,
      );
      return { ...toRemote(res.body!, false), defaultBranch: branch };
    }
    return { ...toRemote(res.body!, true), defaultBranch: branch };
  }

  async getRepo(name: string): Promise<RemoteRepo | null> {
    const res = await this.request<BbRepo>('GET', this.repoPath(name), { allow: [404] });
    if (res.status === 404 || !res.body) return null;
    return toRemote(res.body, await this.isEmpty(name));
  }

  async deleteRepo(name: string): Promise<boolean> {
    const res = await this.request('DELETE', this.repoPath(name), { allow: [404] });
    return res.status !== 404;
  }

  private async isEmpty(name: string): Promise<boolean> {
    const r = await this.request<Page<unknown>>('GET', `${this.repoPath(name)}/refs/branches?pagelen=1`, {
      allow: [404],
    });
    return (r.body?.values ?? []).length === 0;
  }

  // ── files ──────────────────────────────────────────────────────────────────

  async seedFiles(input: SeedInput): Promise<void> {
    await this.commit(input, false);
  }

  async commitFiles(input: CommitFilesInput): Promise<CommitFilesResult> {
    return this.commit(input, true);
  }

  async readFile(input: ReadFileInput): Promise<RepoFile | null> {
    const content = await this.raw(input.repo, input.branch ?? 'main', input.path);
    return content === null ? null : { content, sha: blobSha(content) };
  }

  async branchHead(name: string, branch: string): Promise<string | null> {
    const r = await this.request<{ target?: { hash?: string } }>(
      'GET',
      `${this.repoPath(name)}/refs/branches/${encPath(branch)}`,
      { allow: [404] },
    );
    return r.status === 200 ? (r.body?.target?.hash ?? null) : null;
  }

  /** One commit through `POST /src` (multipart: one field per file path); creates the branch in an empty repo. */
  private async commit(input: CommitFilesInput, skipUnchanged: boolean): Promise<CommitFilesResult> {
    const branch = input.branch ?? 'main';
    const repo = await this.request<BbRepo>('GET', this.repoPath(input.repo), { allow: [404] });
    if (repo.status === 404) throw new GitProviderError('not_found', `repo ${input.repo} not found`, 404);
    let files: SeedFile[] = input.files;
    const parent = await this.branchHead(input.repo, branch);
    if (skipUnchanged && parent) {
      const changed: SeedFile[] = [];
      for (const f of files) if ((await this.raw(input.repo, branch, f.path)) !== f.content) changed.push(f);
      files = changed;
    }
    if (files.length === 0) return { commit: null, changed: [] };
    const identity = input.author ?? DEFAULT_AUTHOR;
    const form = new FormData();
    form.append('message', input.message);
    form.append('branch', branch);
    form.append('author', `${identity.name} <${identity.email}>`);
    if (parent) form.append('parents', parent);
    for (const f of files) form.append(f.path, f.content);
    const path = `${this.repoPath(input.repo)}/src`;
    const res = await this.send('POST', path, form);
    if (res.status !== 201 && res.status !== 200) {
      const text = await res.text().catch(() => '');
      throw new GitProviderError(
        res.status === 401 || res.status === 403 ? 'unauthorized' : 'invalid',
        `Bitbucket refused the commit to ${input.repo} (${res.status})${serverMessage(parseJson(text))}`,
        res.status,
      );
    }
    const location = res.headers.get('location') ?? '';
    const sha = /\/commit\/([0-9a-f]{40})/.exec(location)?.[1] ?? (await this.branchHead(input.repo, branch));
    return { commit: sha, changed: files.map((f) => f.path) };
  }

  /** A file's raw content on a branch; null when the repo, branch or file does not exist. */
  private async raw(repo: string, branch: string, file: string): Promise<string | null> {
    const res = await this.send('GET', `${this.repoPath(repo)}/src/${encPath(branch)}/${encPath(file)}`);
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new GitProviderError(
        res.status === 401 || res.status === 403 ? 'unauthorized' : 'unavailable',
        `Bitbucket error reading ${file} (${res.status})`,
        res.status,
      );
    }
    return res.text();
  }

  // ── per-run tokens: none ───────────────────────────────────────────────────

  issueScopedToken(): Promise<ScopedToken> {
    return Promise.reject(
      new GitProviderError(
        'unauthorized',
        'Bitbucket mints no per-run tokens here; nodes push with the provider credential',
        403,
      ),
    );
  }

  revokeScopedTokens(): Promise<void> {
    return Promise.resolve();
  }

  revokePrincipal(): Promise<boolean> {
    return Promise.resolve(false);
  }

  // ── pull requests ──────────────────────────────────────────────────────────

  /** Opens a pull request of `head` into `base`; an open one for the same branches is updated instead. */
  async openPullRequest(input: OpenPullRequestInput): Promise<PullRequestInfo> {
    const base = `${this.repoPath(input.repo)}/pullrequests`;
    const q = `source.branch.name="${input.head}" AND destination.branch.name="${input.base}" AND state="OPEN"`;
    const open = await this.request<Page<BbPull>>('GET', `${base}?q=${enc(q)}&pagelen=1`);
    const found = open.body?.values?.[0];
    if (found) {
      const updated = await this.request<BbPull>('PUT', `${base}/${found.id}`, {
        body: { title: input.title, description: input.body },
      });
      return toPull(updated.body!);
    }
    const created = await this.request<BbPull>('POST', base, {
      body: {
        title: input.title,
        description: input.body,
        source: { branch: { name: input.head } },
        destination: { branch: { name: input.base } },
        close_source_branch: false,
      },
    });
    return toPull(created.body!);
  }

  async getPullRequest(name: string, number: number): Promise<PullRequestInfo | null> {
    const r = await this.request<BbPull>('GET', `${this.repoPath(name)}/pullrequests/${number}`, { allow: [404] });
    return r.status === 404 || !r.body ? null : toPull(r.body);
  }

  /** One page, newest first; `closed` = merged, declined and superseded. */
  async listPullRequests(name: string, opts: ListPullRequestsOptions = {}): Promise<PullRequestInfo[]> {
    const limit = pullListLimit(opts.limit);
    const states =
      opts.state === 'closed'
        ? ['MERGED', 'DECLINED', 'SUPERSEDED']
        : opts.state === 'all'
          ? ['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED']
          : ['OPEN'];
    const query = `${states.map((s) => `state=${s}`).join('&')}&sort=-created_on&pagelen=${limit}`;
    const r = await this.request<Page<BbPull>>('GET', `${this.repoPath(name)}/pullrequests?${query}`);
    return (r.body?.values ?? []).map(toPull).slice(0, limit);
  }

  /**
   * Comments of a pull request, oldest first (deleted ones left out; inline ones keep their file). With `pullRequest`
   * the participants' verdicts (approved, changes requested) follow as `review` entries; Bitbucket gives them no id,
   * so it is derived from the user, verdict and time (a new verdict is a new entry).
   */
  async listComments(name: string, number: number, opts: { pullRequest?: boolean } = {}): Promise<ProviderComment[]> {
    if (!opts.pullRequest) return [];
    const path = `${this.repoPath(name)}/pullrequests/${number}`;
    const out: ProviderComment[] = [];
    for (const c of await this.pages<BbComment>(`${path}/comments`)) {
      if (c.deleted) continue;
      out.push({
        id: c.id,
        kind: 'comment',
        author: c.user?.nickname ?? c.user?.display_name ?? '',
        body: c.content?.raw ?? '',
        path: c.inline?.path ?? null,
        state: null,
        url: c.links?.html?.href ?? null,
        createdAt: c.created_on ?? '',
      });
    }
    const pr = await this.request<BbPull>('GET', path, { allow: [404] });
    for (const p of pr.body?.participants ?? []) {
      const state = p.state === 'changes_requested' ? 'REQUEST_CHANGES' : p.approved ? 'APPROVED' : null;
      if (!state) continue;
      const author = p.user?.nickname ?? p.user?.display_name ?? '';
      const at = p.participated_on ?? '';
      out.push({
        id: numericId(`${p.user?.uuid ?? author}|${state}|${at}`),
        kind: 'review',
        author,
        body: state === 'APPROVED' ? 'approved' : 'changes requested',
        path: null,
        state,
        url: pr.body?.links?.html?.href ?? null,
        createdAt: at,
      });
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  }

  // ── plumbing ───────────────────────────────────────────────────────────────

  private repoPath(name: string): string {
    return `/repositories/${enc(this.workspace)}/${enc(name.toLowerCase())}`;
  }

  /** A paged list, following `next` (on the API host only), at most 10 pages of 100. */
  private async pages<T>(path: string): Promise<T[]> {
    const out: T[] = [];
    let next: string | undefined = `${path}${path.includes('?') ? '&' : '?'}pagelen=100`;
    for (let i = 0; i < 10 && next; i++) {
      const r: JsonResponse<Page<T>> = await this.request<Page<T>>('GET', next);
      out.push(...(r.body?.values ?? []));
      const n = r.body?.next;
      next = n && n.startsWith(`${BITBUCKET_API}/`) ? n.slice(BITBUCKET_API.length) : undefined;
    }
    return out;
  }

  private auth(): string {
    const token = this.opts.token();
    if (!token) throw new GitProviderError('not_configured', 'Bitbucket token is not set in the vault');
    return this.opts.username
      ? `Basic ${Buffer.from(`${this.opts.username}:${token}`).toString('base64')}`
      : `Bearer ${token}`;
  }

  private request<T = unknown>(method: string, path: string, opts: Opts = {}): Promise<JsonResponse<T>> {
    let authorization: string;
    try {
      authorization = this.auth();
    } catch (err) {
      return Promise.reject(err as Error);
    }
    return jsonRequest<T>({
      label: 'Bitbucket',
      fetch: this.fetchFn,
      timeoutMs: this.timeoutMs,
      url: `${BITBUCKET_API}${path}`,
      method,
      headers: { authorization, 'user-agent': 'VibeMachine' },
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      ...(opts.allow ? { allow: opts.allow } : {}),
      where: path,
    });
  }

  /** A raw request (multipart bodies, file contents): the caller reads the response. */
  private async send(method: string, path: string, body?: FormData): Promise<Response> {
    const authorization = this.auth();
    try {
      return await this.fetchFn(`${BITBUCKET_API}${path}`, {
        method,
        headers: { authorization, 'user-agent': 'VibeMachine' },
        ...(body ? { body } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      throw new GitProviderError(
        'unavailable',
        `Bitbucket unreachable (${method} ${stripQuery(path)}: ${fetchFailure(err, this.timeoutMs)})`,
      );
    }
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A stable positive 31-bit id from a string (FNV-1a). */
function numericId(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 1 || 1;
}

function toPull(p: BbPull): PullRequestInfo {
  const merged = p.state === 'MERGED';
  return {
    number: p.id,
    url: p.links?.html?.href ?? '',
    title: p.title,
    state: merged ? 'merged' : p.state === 'OPEN' ? 'open' : 'closed',
    head: p.source?.branch?.name ?? '',
    base: p.destination?.branch?.name ?? '',
    mergeSha: merged ? (p.merge_commit?.hash ?? null) : null,
  };
}

function toRemote(r: BbRepo, empty: boolean): RemoteRepo {
  const clone = r.links?.clone ?? [];
  // The https clone link carries the account name (`https://user@bitbucket.org/…`): credentials come separately.
  const https = (clone.find((c) => c.name === 'https')?.href ?? '').replace(/^https:\/\/[^@/]+@/, 'https://');
  const [owner, name] = r.full_name.split('/');
  return {
    owner: owner ?? r.workspace?.slug ?? '',
    name: name ?? r.slug,
    fullName: r.full_name,
    cloneUrl: https || `https://bitbucket.org/${r.full_name}.git`,
    sshUrl: clone.find((c) => c.name === 'ssh')?.href ?? '',
    htmlUrl: r.links?.html?.href ?? `https://bitbucket.org/${r.full_name}`,
    defaultBranch: r.mainbranch?.name ?? 'main',
    private: r.is_private ?? true,
    empty,
  };
}
