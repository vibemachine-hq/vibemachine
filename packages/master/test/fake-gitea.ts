/**
 * A tiny HTTP stand-in for a Gitea instance (task VM-44): version, the token's admin user, repo creation and lookup —
 * enough for a provider check and a project's repo creation without a container. Requests with another token get 401.
 * Every request is recorded (`requests`) so tests can see what the master asked for. Issues (task VM-1227): `addIssue`
 * puts one on a repo; the issue list, one issue, its comments, posting a comment and closing it answer like Gitea, so
 * the issue sync and its intake run against it (nobody but the admin is a collaborator, no pull requests).
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { listenServerOnTestPort } from './ports.js';

export interface FakeGitea {
  url: string;
  requests: { method: string; path: string; body: unknown; authorization: string | undefined }[];
  /** Repos created through the API, by name. */
  repos: Map<string, Record<string, unknown>>;
  /** Issues per repo name (task VM-1227). */
  issues: Map<string, FakeGiteaIssue[]>;
  /** A new open issue on a repo (its number counts per repo, from 1). */
  addIssue(repo: string, input: { title: string; body?: string; author?: string; labels?: string[] }): FakeGiteaIssue;
  close(): Promise<void>;
}

export interface FakeGiteaIssue {
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  labels: { name: string }[];
  html_url: string;
  user: { login: string };
  updated_at: string;
  comments: { id: number; body: string; user: { login: string }; html_url: string; created_at: string }[];
}

export async function startFakeGitea(opts: { token: string; port?: number; admin?: string }): Promise<FakeGitea> {
  const admin = opts.admin ?? 'vibem-admin';
  const requests: FakeGitea['requests'] = [];
  const repos = new Map<string, Record<string, unknown>>();
  const issues = new Map<string, FakeGiteaIssue[]>();
  let comments = 0;
  let base = '';
  const repoJson = (name: string) => ({
    name,
    full_name: `${admin}/${name}`,
    owner: { login: admin },
    clone_url: `${base}/${admin}/${name}.git`,
    ssh_url: '',
    html_url: `${base}/${admin}/${name}`,
    default_branch: 'main',
    private: true,
    empty: true,
  });
  const issueJson = (i: FakeGiteaIssue) => {
    const { comments: _comments, ...rest } = i;
    return { ...rest, pull_request: null };
  };
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const path = (req.url ?? '/').replace(/\?.*$/, '');
      const query = new URLSearchParams((req.url ?? '').replace(/^[^?]*\??/, ''));
      let body: unknown;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = raw;
      }
      requests.push({ method: req.method ?? 'GET', path, body, authorization: req.headers.authorization });
      const send = (status: number, json?: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(json === undefined ? '' : JSON.stringify(json));
      };
      if (path === '/api/v1/version') return send(200, { version: '1.22.6' });
      if (req.headers.authorization !== `token ${opts.token}`) return send(401, { message: 'token is required' });
      if (path === '/api/v1/user') return send(200, { login: admin, id: 1, is_admin: true });
      if (path === `/api/v1/orgs/${admin}`) return send(404, { message: 'not found' });
      if (path === `/api/v1/users/${admin}`) return send(200, { login: admin, id: 1 });
      if (req.method === 'POST' && path === '/api/v1/user/repos') {
        const name = (body as { name?: string } | undefined)?.name ?? '';
        if (repos.has(name)) return send(409, { message: 'repository already exists' });
        repos.set(name, repoJson(name));
        return send(201, repos.get(name));
      }
      const issuePath = new RegExp(`^/api/v1/repos/${admin}/([^/]+)/issues(?:/(\\d+)(/comments)?)?$`).exec(path);
      if (issuePath) {
        const list = issues.get(decodeURIComponent(issuePath[1]!)) ?? [];
        if (!issuePath[2]) {
          if (req.method !== 'GET') return send(201, {});
          // No pull requests here; the list is short enough for one page.
          if (query.get('type') === 'pulls') return send(200, []);
          return send(200, query.get('page') && query.get('page') !== '1' ? [] : list.map(issueJson));
        }
        const issue = list.find((i) => i.number === Number(issuePath[2]));
        if (!issue) return send(404, { message: 'not found' });
        if (issuePath[3]) {
          if (req.method === 'POST') {
            const comment = {
              id: ++comments,
              body: String((body as { body?: string } | undefined)?.body ?? ''),
              user: { login: admin },
              html_url: `${issue.html_url}#issuecomment-${comments}`,
              created_at: new Date().toISOString(),
            };
            issue.comments.push(comment);
            return send(201, comment);
          }
          return send(200, query.get('page') && query.get('page') !== '1' ? [] : issue.comments);
        }
        if (req.method === 'PATCH') {
          const state = (body as { state?: string } | undefined)?.state;
          if (state === 'closed' || state === 'open') issue.state = state;
          issue.updated_at = new Date().toISOString();
        }
        return send(200, issueJson(issue));
      }
      const repo = new RegExp(`^/api/v1/repos/${admin}/([^/]+)$`).exec(path);
      if (repo && req.method === 'GET') {
        const r = repos.get(decodeURIComponent(repo[1]!));
        return r ? send(200, r) : send(404, { message: 'not found' });
      }
      // Everything else a project may set up (hooks, protection, contents) is accepted.
      return req.method === 'GET' ? send(404, { message: 'not found' }) : send(201, {});
    });
  });
  // A given port is the caller's; else a free test port, retried when another worker takes it first (VM-759).
  if (opts.port !== undefined) {
    const port = opts.port;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  } else await listenServerOnTestPort(server);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: base,
    requests,
    repos,
    issues,
    addIssue(repo, input) {
      const list = issues.get(repo) ?? [];
      const number = list.length + 1;
      const issue: FakeGiteaIssue = {
        number,
        title: input.title,
        body: input.body ?? '',
        state: 'open',
        labels: (input.labels ?? []).map((name) => ({ name })),
        html_url: `${base}/${admin}/${repo}/issues/${number}`,
        user: { login: input.author ?? 'stranger' },
        updated_at: new Date().toISOString(),
        comments: [],
      };
      issues.set(repo, [...list, issue]);
      return issue;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
