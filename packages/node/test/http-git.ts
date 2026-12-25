/**
 * A plain smart-HTTP git server for tests (task 332): `git http-backend` behind HTTP Basic auth, serving the bare repos
 * of one directory at `http://127.0.0.1:<port>/<name>.git`. Every request's credentials are recorded, so tests can
 * check which credential reached which server. Bind it to a free test port (3101–3119).
 */
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';

export interface HttpGitServer {
  url: string;
  /** `user:password` of every request that sent credentials. */
  seen: string[];
  /**
   * An outage: every connection is dropped until `up()`. The port stays bound, so no other test worker takes it before
   * the server is back at the same URL (VM-2955); never `close()` and start again on the old port.
   */
  down(): void;
  up(): void;
  close(): Promise<void>;
}

/**
 * Serves `root` on `port`; only `user:password` may read and push (anonymous requests get a 401 challenge).
 * `lfs` (VM-2410): a directory for Git LFS contents; without it the LFS API answers 404 like a server without LFS.
 * `readOnly` (VM-2184): a second credential that may read, and gets 403 on the push service like a read-only token.
 */
export async function startHttpGit(
  root: string,
  port: number,
  auth: { username: string; password: string },
  opts: { readOnly?: { username: string; password: string }; lfs?: string } = {},
): Promise<HttpGitServer> {
  const backend = join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), 'git-http-backend');
  const seen: string[] = [];
  const expected = `${auth.username}:${auth.password}`;
  const server: Server = createServer((req, res) => {
    const header = req.headers.authorization ?? '';
    const given = header.startsWith('Basic ') ? Buffer.from(header.slice(6), 'base64').toString() : '';
    if (given) seen.push(given);
    const url = new URL(req.url ?? '/', 'http://x');
    const reader = opts.readOnly ? `${opts.readOnly.username}:${opts.readOnly.password}` : null;
    if (given === reader) {
      if (url.searchParams.get('service') === 'git-receive-pack' || url.pathname.endsWith('/git-receive-pack')) {
        res.writeHead(403).end('write access denied');
        return;
      }
    } else if (given !== expected) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }).end();
      return;
    }
    const lfs = /\/info\/lfs\/(.*)$/.exec(url.pathname)?.[1];
    if (lfs !== undefined) {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const json = (status: number, value: unknown) =>
          res.writeHead(status, { 'Content-Type': 'application/vnd.git-lfs+json' }).end(JSON.stringify(value));
        const oid = /^objects\/([0-9a-f]{64})$/.exec(lfs)?.[1];
        if (opts.lfs && oid && req.method === 'PUT') {
          mkdirSync(opts.lfs, { recursive: true });
          writeFileSync(join(opts.lfs, oid), body);
          res.writeHead(200).end();
        } else if (opts.lfs && oid && req.method === 'GET' && existsSync(join(opts.lfs, oid))) {
          res.writeHead(200).end(readFileSync(join(opts.lfs, oid)));
        } else if (opts.lfs && lfs === 'objects/batch') {
          const { objects, operation } = JSON.parse(body.toString()) as {
            objects: { oid: string; size: number }[];
            operation: string;
          };
          const href = `http://${req.headers.host}${url.pathname.replace(/batch$/, '')}`;
          json(200, {
            transfer: 'basic',
            // Like Gitea: the action's headers repeat the caller's own credential.
            objects: objects.map((o) => {
              const has = existsSync(join(opts.lfs!, o.oid));
              const action = { href: `${href}${o.oid}`, header: { Authorization: header } };
              if (operation === 'download')
                return has
                  ? { ...o, actions: { download: action } }
                  : { ...o, error: { code: 404, message: 'Object does not exist' } };
              return has ? o : { ...o, actions: { upload: action } };
            }),
          });
        } else json(404, { message: 'Not found' });
      });
      return;
    }
    const child = spawn(backend, [], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        REMOTE_USER: auth.username,
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method ?? 'GET',
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        ...(req.headers['content-encoding'] ? { HTTP_CONTENT_ENCODING: req.headers['content-encoding'] } : {}),
        ...(req.headers['git-protocol'] ? { GIT_PROTOCOL: String(req.headers['git-protocol']) } : {}),
      },
    });
    req.pipe(child.stdin);
    // CGI output: headers, a blank line, then the body.
    let head = Buffer.alloc(0);
    let headersDone = false;
    child.stdout.on('data', (chunk: Buffer) => {
      if (headersDone) {
        res.write(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      headersDone = true;
      let status = 200;
      for (const line of head.subarray(0, end).toString().split('\r\n')) {
        const i = line.indexOf(':');
        if (i < 0) continue;
        const k = line.slice(0, i).trim();
        const v = line.slice(i + 1).trim();
        if (k.toLowerCase() === 'status') status = Number.parseInt(v, 10);
        else res.setHeader(k, v);
      }
      res.statusCode = status;
      res.write(head.subarray(end + 4));
    });
    child.on('close', () => res.end());
    child.on('error', () => res.writeHead(500).end());
  });
  let isDown = false;
  server.on('connection', (socket) => {
    if (isDown) socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    down: () => {
      isDown = true;
      server.closeAllConnections();
    },
    up: () => {
      isDown = false;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
