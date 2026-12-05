/**
 * A tiny HTTP stand-in for a Gitea instance (task VM-44): version, the token's admin user, repo creation and lookup —
 * enough for a provider check and a project's repo creation without a container. Requests with another token get 401.
 * Every request is recorded (`requests`) so tests can see what the master asked for.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { listenServerOnTestPort } from './ports.js';

export interface FakeGitea {
  url: string;
  requests: { method: string; path: string; body: unknown; authorization: string | undefined }[];
  /** Repos created through the API, by name. */
  repos: Map<string, Record<string, unknown>>;
  close(): Promise<void>;
}

export async function startFakeGitea(opts: { token: string; port?: number; admin?: string }): Promise<FakeGitea> {
  const admin = opts.admin ?? 'vibem-admin';
  const requests: FakeGitea['requests'] = [];
  const repos = new Map<string, Record<string, unknown>>();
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
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const path = (req.url ?? '/').replace(/\?.*$/, '');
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
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
