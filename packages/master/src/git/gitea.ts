import { randomBytes } from 'node:crypto';
import { machineUsername } from './naming.js';
import {
  GitProviderError,
  type CommitFilesInput,
  type CommitFilesResult,
  type CreateRepoInput,
  type GitProvider,
  type GitProviderStatus,
  type ProtectBranchesInput,
  type RemoteRepo,
  type RepoAccess,
  type ScopedToken,
  type ScopedTokenInput,
  type SeedInput,
} from './provider.js';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface GiteaProviderOptions {
  /** Base URL of the Gitea server, e.g. `http://10.0.1.10:3000`. */
  url: string;
  /** Admin token, read on every call (it lives in the vault and may be set or rotated after startup). */
  token: () => string | undefined;
  /** Organisation or user that owns project repos; default: the token's user. */
  owner?: string;
  fetch?: FetchLike;
  /** Per-request timeout (default 15 s). */
  timeoutMs?: number;
}

/** Token scopes per access level (Gitea ≥ 1.20 scope names). */
const TOKEN_SCOPES: Record<RepoAccess, string[]> = {
  read: ['read:repository', 'read:issue', 'read:user'],
  write: ['write:repository', 'write:issue', 'read:user'],
};

interface GiteaRepo {
  name: string;
  full_name: string;
  owner: { login: string };
  clone_url: string;
  ssh_url: string;
  html_url: string;
  default_branch: string;
  private: boolean;
  empty: boolean;
}

/** `GET /repos/{owner}/{repo}/contents/{path}` for a file (content base64, with line breaks). */
interface GiteaContent {
  type: string;
  sha: string;
  content?: string | null;
}

interface RequestOpts {
  body?: unknown;
  /** Basic auth instead of the admin token (Gitea requires it for token management). */
  basic?: { username: string; password: string };
  /** Statuses returned to the caller instead of thrown. */
  allow?: number[];
}

/** Gitea implementation of {@link GitProvider} over its REST API (`/api/v1`). */
export class GiteaProvider implements GitProvider {
  readonly name = 'gitea';
  readonly capabilities = { repos: true, scopedTokens: true, pullRequests: false, branchProtection: true };
  private readonly base: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private ownerInfo: Promise<{ login: string; isOrg: boolean }> | undefined;

  constructor(private readonly opts: GiteaProviderOptions) {
    let parsed: URL;
    try {
      parsed = new URL(opts.url);
    } catch {
      throw new GitProviderError('invalid', `invalid Gitea URL "${opts.url}"`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new GitProviderError('invalid', 'Gitea URL must be http(s)');
    }
    this.base = parsed.toString().replace(/\/+$/, '');
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  async check(): Promise<GitProviderStatus> {
    const status: GitProviderStatus = { kind: 'gitea', ok: false, url: this.base };
    try {
      const v = await this.request<{ version: string }>('GET', '/version');
      status.version = v.body?.version;
      const owner = await this.owner();
      status.owner = owner.login;
      status.ok = true;
    } catch (err) {
      status.error = err instanceof Error ? err.message : String(err);
      this.ownerInfo = undefined;
    }
    return status;
  }

  async createRepo(input: CreateRepoInput): Promise<RemoteRepo> {
    const owner = await this.owner();
    const me = await this.tokenUser();
    const path = owner.isOrg
      ? `/orgs/${enc(owner.login)}/repos`
      : owner.login === me
        ? '/user/repos'
        : `/admin/users/${enc(owner.login)}/repos`;
    const res = await this.request<GiteaRepo>('POST', path, {
      body: {
        name: input.name,
        description: input.description ?? '',
        private: input.private ?? true,
        auto_init: input.autoInit ?? false,
        default_branch: input.defaultBranch ?? 'main',
      },
      allow: [409],
    });
    if (res.status === 409)
      throw new GitProviderError('exists', `repo ${owner.login}/${input.name} already exists`, 409);
    return toRemote(res.body as GiteaRepo);
  }

  async getRepo(name: string): Promise<RemoteRepo | null> {
    const owner = await this.owner();
    const res = await this.request<GiteaRepo>('GET', `/repos/${enc(owner.login)}/${enc(name)}`, { allow: [404] });
    return res.status === 404 ? null : toRemote(res.body as GiteaRepo);
  }

  async deleteRepo(name: string): Promise<boolean> {
    const owner = await this.owner();
    const res = await this.request('DELETE', `/repos/${enc(owner.login)}/${enc(name)}`, { allow: [404] });
    return res.status !== 404;
  }

  async seedFiles(input: SeedInput): Promise<void> {
    const owner = await this.owner();
    const branch = input.branch ?? 'main';
    const repo = await this.getRepo(input.repo);
    if (!repo) throw new GitProviderError('not_found', `repo ${owner.login}/${input.repo} not found`, 404);
    const identity = input.author ?? { name: 'VibeMachine', email: 'vibemachine@vibemachine.invalid' };
    await this.request('POST', `/repos/${enc(owner.login)}/${enc(input.repo)}/contents`, {
      body: {
        message: input.message,
        // An empty repo has no branch yet: Gitea creates it from `branch`.
        branch: repo.empty ? undefined : branch,
        new_branch: repo.empty ? branch : undefined,
        author: identity,
        committer: identity,
        files: input.files.map((f) => ({
          operation: 'create',
          path: f.path,
          content: Buffer.from(f.content, 'utf8').toString('base64'),
        })),
      },
    });
  }

  async commitFiles(input: CommitFilesInput): Promise<CommitFilesResult> {
    const owner = await this.owner();
    const branch = input.branch ?? 'main';
    const repo = await this.getRepo(input.repo);
    if (!repo) throw new GitProviderError('not_found', `repo ${owner.login}/${input.repo} not found`, 404);
    const base = `/repos/${enc(owner.login)}/${enc(input.repo)}`;
    const ops: { operation: 'create' | 'update'; path: string; content: string; sha?: string }[] = [];
    for (const f of input.files) {
      const content = Buffer.from(f.content, 'utf8').toString('base64');
      let existing: GiteaContent | undefined;
      if (!repo.empty) {
        const res = await this.request<GiteaContent>(
          'GET',
          `${base}/contents/${f.path.split('/').map(enc).join('/')}?ref=${enc(branch)}`,
          { allow: [404] },
        );
        existing = res.status === 200 ? res.body : undefined;
      }
      if (existing?.type === 'file' && existing.content?.replace(/\s/g, '') === content) continue;
      ops.push(
        existing?.sha
          ? { operation: 'update', path: f.path, content, sha: existing.sha }
          : { operation: 'create', path: f.path, content },
      );
    }
    if (ops.length === 0) return { commit: null, changed: [] };
    const identity = input.author ?? { name: 'VibeMachine', email: 'vibemachine@vibemachine.invalid' };
    const res = await this.request<{ commit?: { sha?: string } }>('POST', `${base}/contents`, {
      body: {
        message: input.message,
        branch: repo.empty ? undefined : branch,
        new_branch: repo.empty ? branch : undefined,
        author: identity,
        committer: identity,
        files: ops,
      },
    });
    return { commit: res.body?.commit?.sha ?? null, changed: ops.map((o) => o.path) };
  }

  async issueScopedToken(input: ScopedTokenInput): Promise<ScopedToken> {
    const owner = await this.owner();
    const username = machineUsername(input.principal);
    // A fresh random password each time: it is used once to manage tokens (Gitea requires basic auth for that) and
    // never stored; the master can always reset it with the admin token.
    const password = `${randomBytes(24).toString('base64url')}aA1!`;
    await this.upsertMachineUser(username, password);

    const wanted = new Map(input.repos.map((r) => [r.name, r.access]));
    for (const [repo, access] of wanted) {
      await this.request('PUT', `/repos/${enc(owner.login)}/${enc(repo)}/collaborators/${enc(username)}`, {
        body: { permission: access },
      });
    }
    // Drop access to repos of the owner that are no longer listed.
    for (const r of await this.accessibleRepos({ username, password })) {
      if (r.owner.login === owner.login && !wanted.has(r.name)) {
        await this.request('DELETE', `/repos/${enc(owner.login)}/${enc(r.name)}/collaborators/${enc(username)}`, {
          allow: [404],
        });
      }
    }

    const basic = { username, password };
    const tokens = await this.request<{ id: number; name: string }[]>('GET', `/users/${enc(username)}/tokens`, {
      basic,
    });
    for (const t of tokens.body ?? []) {
      if (t.name === input.tokenName) {
        await this.request('DELETE', `/users/${enc(username)}/tokens/${t.id}`, { basic, allow: [404] });
      }
    }
    const access: RepoAccess = input.scope ?? ([...wanted.values()].includes('write') ? 'write' : 'read');
    const created = await this.request<{ sha1: string }>('POST', `/users/${enc(username)}/tokens`, {
      basic,
      body: { name: input.tokenName, scopes: TOKEN_SCOPES[access] },
    });
    const token = created.body?.sha1;
    if (!token) throw new GitProviderError('unavailable', 'Gitea did not return the token');
    return { username, tokenName: input.tokenName, token };
  }

  /**
   * Branch protection rules (task 287): pushes only by the admin account the master acts as (the token's user), no
   * force pushes, no deletion. Run machine accounts are write collaborators (they push `vibem/run-<id>`), so a leaked
   * push token cannot touch these branches. Created or updated in place (idempotent).
   */
  async protectBranches(input: ProtectBranchesInput): Promise<void> {
    const owner = await this.owner();
    const admin = await this.tokenUser();
    const base = `/repos/${enc(owner.login)}/${enc(input.repo)}/branch_protections`;
    const existing = await this.request<{ rule_name?: string; branch_name?: string }[]>('GET', base);
    const names = new Set((existing.body ?? []).map((r) => r.rule_name ?? r.branch_name ?? ''));
    for (const branch of [...new Set(input.branches)]) {
      const rule = {
        enable_push: true,
        enable_push_whitelist: true,
        push_whitelist_usernames: [admin],
        push_whitelist_deploy_keys: false,
        enable_force_push: false,
        enable_merge_whitelist: true,
        merge_whitelist_usernames: [admin],
      };
      if (names.has(branch)) await this.request('PATCH', `${base}/${enc(branch)}`, { body: rule });
      else await this.request('POST', base, { body: { rule_name: branch, branch_name: branch, ...rule } });
    }
  }

  async revokeScopedTokens(principal: string, tokenNames: readonly string[]): Promise<void> {
    if (tokenNames.length === 0) return;
    const username = machineUsername(principal);
    // Token management needs basic auth of the account: reset its password to a fresh random one (never stored).
    const password = `${randomBytes(24).toString('base64url')}aA1!`;
    const reset = await this.request('PATCH', `/admin/users/${enc(username)}`, {
      body: { login_name: username, source_id: 0, password, must_change_password: false },
      allow: [404],
    });
    if (reset.status === 404) return;
    const basic = { username, password };
    const tokens = await this.request<{ id: number; name: string }[]>('GET', `/users/${enc(username)}/tokens`, {
      basic,
    });
    const names = new Set(tokenNames);
    for (const t of tokens.body ?? []) {
      if (names.has(t.name)) {
        await this.request('DELETE', `/users/${enc(username)}/tokens/${t.id}`, { basic, allow: [404] });
      }
    }
  }

  async revokePrincipal(principal: string): Promise<boolean> {
    const username = machineUsername(principal);
    const res = await this.request('DELETE', `/admin/users/${enc(username)}?purge=true`, { allow: [404] });
    return res.status !== 404;
  }

  /** Every repo the machine account can reach (`GET /user/repos` as that account, paginated). */
  private async accessibleRepos(basic: { username: string; password: string }) {
    const all: { name: string; owner: { login: string } }[] = [];
    for (let page = 1; page <= 100; page++) {
      const res = await this.request<{ name: string; owner: { login: string } }[]>(
        'GET',
        `/user/repos?limit=50&page=${page}`,
        { basic },
      );
      const items = res.body ?? [];
      all.push(...items);
      if (items.length < 50) break;
    }
    return all;
  }

  private async upsertMachineUser(username: string, password: string): Promise<void> {
    const res = await this.request('POST', '/admin/users', {
      body: {
        username,
        email: `${username}@vibemachine.invalid`,
        password,
        must_change_password: false,
        send_notify: false,
        visibility: 'private',
        full_name: 'VibeMachine machine account',
      },
      allow: [422],
    });
    if (res.status === 422) {
      // Exists already: reset the password so this call can manage its tokens.
      await this.request('PATCH', `/admin/users/${enc(username)}`, {
        body: { login_name: username, source_id: 0, password, must_change_password: false },
      });
    }
  }

  private async tokenUser(): Promise<string> {
    const me = await this.request<{ login: string; is_admin: boolean }>('GET', '/user');
    if (!me.body?.is_admin) throw new GitProviderError('unauthorized', 'the Gitea token must belong to an admin');
    return me.body.login;
  }

  /** Resolves (and caches) the repo owner: configured org/user or the token's own user. */
  private owner(): Promise<{ login: string; isOrg: boolean }> {
    this.ownerInfo ??= (async () => {
      const login = this.opts.owner ?? (await this.tokenUser());
      const org = await this.request('GET', `/orgs/${enc(login)}`, { allow: [404] });
      if (org.status !== 404) return { login, isOrg: true };
      const user = await this.request('GET', `/users/${enc(login)}`, { allow: [404] });
      if (user.status === 404) throw new GitProviderError('not_found', `Gitea owner "${login}" does not exist`, 404);
      return { login, isOrg: false };
    })();
    this.ownerInfo.catch(() => (this.ownerInfo = undefined));
    return this.ownerInfo;
  }

  private async request<T = unknown>(
    method: string,
    path: string,
    opts: RequestOpts = {},
  ): Promise<{ status: number; body: T | undefined }> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (opts.basic) {
      headers.authorization = `Basic ${Buffer.from(`${opts.basic.username}:${opts.basic.password}`).toString('base64')}`;
    } else {
      const token = this.opts.token();
      if (!token) throw new GitProviderError('not_configured', 'Gitea admin token is not set in the vault');
      headers.authorization = `token ${token}`;
    }
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}/api/v1${path}`, {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      const reason = err instanceof Error ? err.name : 'error';
      throw new GitProviderError('unavailable', `Gitea unreachable (${method} ${stripQuery(path)}: ${reason})`);
    }
    const text = await res.text();
    let body: T | undefined;
    if (text) {
      try {
        body = JSON.parse(text) as T;
      } catch {
        body = undefined;
      }
    }
    if (res.ok || opts.allow?.includes(res.status)) return { status: res.status, body };
    const where = `${method} ${stripQuery(path)}`;
    const detail = giteaMessage(body);
    if (res.status === 401 || res.status === 403) {
      throw new GitProviderError('unauthorized', `Gitea refused ${where} (${res.status})${detail}`, res.status);
    }
    if (res.status === 404) throw new GitProviderError('not_found', `Gitea: ${where} not found${detail}`, 404);
    if (res.status === 409) throw new GitProviderError('exists', `Gitea: ${where} conflict${detail}`, 409);
    if (res.status === 400 || res.status === 422) {
      throw new GitProviderError('invalid', `Gitea rejected ${where} (${res.status})${detail}`, res.status);
    }
    throw new GitProviderError('unavailable', `Gitea error on ${where} (${res.status})${detail}`, res.status);
  }
}

function toRemote(r: GiteaRepo): RemoteRepo {
  return {
    owner: r.owner.login,
    name: r.name,
    fullName: r.full_name,
    cloneUrl: r.clone_url,
    sshUrl: r.ssh_url ?? '',
    htmlUrl: r.html_url,
    defaultBranch: r.default_branch,
    private: r.private,
    empty: r.empty,
  };
}

function enc(s: string): string {
  return encodeURIComponent(s);
}

function stripQuery(path: string): string {
  return path.split('?')[0] ?? path;
}

/** Short server message for errors (Gitea answers `{message}`); capped, never echoes request bodies. */
function giteaMessage(body: unknown): string {
  if (body && typeof body === 'object' && 'message' in body && typeof body.message === 'string') {
    return `: ${body.message.slice(0, 200)}`;
  }
  return '';
}
