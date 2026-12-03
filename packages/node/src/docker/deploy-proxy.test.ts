// The deploy-target socket against a fake daemon on a unix socket (VM-230): a deploy of target `dev` sees and
// touches compose project vibem-dev only — prod's containers, networks and volumes do not exist for it.
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import { connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COMPOSE_PROJECT_LABEL as P } from './deploy-policy.js';
import { DeployDockerProxy, registryAuthHeader } from './deploy-proxy.js';
import type { DeployTarget } from './deploy-targets.js';

const target: DeployTarget = {
  name: 'dev',
  composeProject: 'vibem-dev',
  ports: [3100],
  binds: ['/var/run/docker.sock'],
  volumes: ['vibem-dev-data'],
  imageRepos: ['vibemachine'],
  env: {},
};
const containers: Record<string, Record<string, string>> = {
  'vibem-dev-master-1': { [P]: 'vibem-dev' },
  'vibem-prod-master-1': { [P]: 'vibem-prod' },
};
const volumes: Record<string, Record<string, string>> = {
  'vibem-dev-data': { [P]: 'vibem-dev' },
  'vibem-prod-data': { [P]: 'vibem-prod' },
};

interface Reply {
  status: number;
  body: string;
}

function call(socketPath: string, method: string, path: string, body?: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      { socketPath, method, path, headers: data ? { 'content-type': 'application/json' } : {} },
      (res: IncomingMessage) => {
        let text = '';
        res.on('data', (d: Buffer) => (text += d.toString('utf8')));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

describe('DeployDockerProxy (VM-230)', () => {
  let dir: string;
  let daemon: Server;
  let seen: string[];
  let auths: Map<string, string | undefined>;
  let proxy: DeployDockerProxy;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-deploy-proxy-'));
    seen = [];
    auths = new Map();
    daemon = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://d');
      const path = url.pathname.replace(/^\/v\d+\.\d+/, '');
      seen.push(`${req.method} ${path}${url.search}`);
      auths.set(`${req.method} ${path}${url.search}`, req.headers['x-registry-auth'] as string | undefined);
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      let m: RegExpExecArray | null;
      if ((m = /^\/containers\/([^/]+)\/json$/.exec(path))) {
        const labels = containers[decodeURIComponent(m[1]!)];
        return labels ? json(200, { Name: `/${m[1]}`, Config: { Labels: labels } }) : json(404, { message: 'no' });
      }
      if ((m = /^\/volumes\/([^/]+)$/.exec(path)) && req.method === 'GET') {
        const labels = volumes[decodeURIComponent(m[1]!)];
        return labels ? json(200, { Name: m[1], Labels: labels }) : json(404, { message: 'no' });
      }
      if (path === '/containers/json') return json(200, []);
      if (path === '/containers/create') return json(201, { Id: 'new' });
      if (/^\/containers\/[^/]+\/start$/.test(path)) return void res.writeHead(204).end();
      if (path === '/_ping') return void res.writeHead(200).end('OK');
      if (path.startsWith('/images/')) return json(200, [{ Untagged: path }]);
      json(404, { message: `fake: ${path}` });
    });
    await new Promise<void>((resolve) => daemon.listen(join(dir, 'daemon.sock'), resolve));
    proxy = new DeployDockerProxy({ daemonSocket: join(dir, 'daemon.sock'), socketPath: join(dir, 'd.sock'), target });
    await proxy.start();
  });

  afterEach(async () => {
    await proxy.close();
    daemon.closeAllConnections();
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('listings are filtered to the project; its own container works; prod does not exist', async () => {
    expect((await call(proxy.socketPath, 'GET', '/v1.47/_ping')).status).toBe(200);
    await call(proxy.socketPath, 'GET', '/v1.47/containers/json?all=1');
    const list = seen.find((s) => s.startsWith('GET /containers/json'))!;
    expect(decodeURIComponent(list)).toContain(`"label":["${P}=vibem-dev"]`);
    expect((await call(proxy.socketPath, 'POST', '/v1.47/containers/vibem-dev-master-1/start')).status).toBe(204);
    const prod = await call(proxy.socketPath, 'POST', '/v1.47/containers/vibem-prod-master-1/stop');
    expect(prod.status).toBe(404);
    expect(prod.body).toMatch(/No such container/);
    expect((await call(proxy.socketPath, 'GET', '/v1.47/volumes/vibem-prod-data')).status).toBe(404);
    expect((await call(proxy.socketPath, 'GET', '/v1.47/volumes/vibem-dev-data')).status).toBe(200);
    expect(seen).not.toContain('POST /containers/vibem-prod-master-1/stop');
  });

  it('creates are checked before they reach the daemon (volume labels looked up)', async () => {
    const body = (src: string) => ({
      Labels: { [P]: 'vibem-dev' },
      HostConfig: { Memory: 64 << 20, Mounts: [{ Type: 'volume', Source: src, Target: '/data' }] },
    });
    const ok = await call(
      proxy.socketPath,
      'POST',
      '/v1.47/containers/create?name=vibem-dev-master-1',
      body('vibem-dev-data'),
    );
    expect(ok.status).toBe(201);
    const bad = await call(
      proxy.socketPath,
      'POST',
      '/v1.47/containers/create?name=vibem-dev-master-1',
      body('vibem-prod-data'),
    );
    expect(bad.status).toBe(403);
    expect(bad.body).toMatch(/vibem-prod-data/);
    expect(seen.filter((s) => s.startsWith('POST /containers/create'))).toHaveLength(1);
  });

  it('image removal only for its repositories', async () => {
    expect((await call(proxy.socketPath, 'DELETE', '/v1.47/images/vibemachine:deploy-1')).status).toBe(200);
    expect((await call(proxy.socketPath, 'DELETE', '/v1.47/images/gitea/gitea:1.22')).status).toBe(403);
  });

  it('builds and tags only onto its image tags (VM-232)', async () => {
    expect((await call(proxy.socketPath, 'POST', '/v1.47/images/abc/tag?repo=vibemachine&tag=deploy-2')).status).toBe(
      200,
    );
    expect((await call(proxy.socketPath, 'POST', '/v1.47/images/abc/tag?repo=gitea/gitea&tag=1')).status).toBe(403);
    expect((await call(proxy.socketPath, 'POST', '/v1.47/build?t=gitea%2Fgitea%3A1')).status).toBe(403);
    expect(seen.some((s) => s.startsWith('POST /images/abc/tag'))).toBe(true);
    expect(seen.some((s) => s.includes('gitea'))).toBe(false);
  });

  it('refuses HTTP upgrades (attach/exec)', async () => {
    const reply = await new Promise<string>((resolve, reject) => {
      const s = connect(proxy.socketPath, () => {
        s.write(
          'POST /v1.47/containers/vibem-dev-master-1/attach HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n',
        );
      });
      let text = '';
      s.on('data', (d) => (text += d.toString('utf8')));
      s.on('end', () => resolve(text));
      s.on('error', reject);
    });
    expect(reply).toMatch(/^HTTP\/1.1 403/);
  });

  it('X-Registry-Auth is padded URL-safe base64, as the daemon decodes it, for every length (VM-532)', () => {
    // Go's base64.URLEncoding (moby's decoder) needs whole 4-character groups; a pull silently drops a header it
    // cannot decode. Every remainder of the JSON length mod 3 must decode to the full login.
    for (const password of ['a', 'ab', 'abc', 'tok/+?ÿ']) {
      const auth = registryAuthHeader({ registry: '10.0.1.5:3200', username: 'vibem', password });
      expect(auth.length % 4).toBe(0);
      expect(auth).toMatch(/^[A-Za-z0-9_-]+={0,2}$/);
      const std = auth.replace(/-/g, '+').replace(/_/g, '/');
      expect(JSON.parse(Buffer.from(std, 'base64').toString())).toEqual({
        username: 'vibem',
        password,
        serveraddress: '10.0.1.5:3200',
      });
    }
  });

  it('registry images (VM-208): pushes only into the project prefix, the node adds the login to pushes and pulls', async () => {
    const access = {
      registry: 'registry.example.com',
      prefix: 'registry.example.com/team/web-',
      base_image: 'registry.example.com/team/vibemachine-run:0.9.0',
      username: 'ci',
      password: 's3cret',
    };
    const auth = registryAuthHeader(access);
    expect(JSON.parse(Buffer.from(auth, 'base64url').toString())).toEqual({
      username: 'ci',
      password: 's3cret',
      serveraddress: 'registry.example.com',
    });
    // Without registry access a push is refused.
    const none = await call(proxy.socketPath, 'POST', '/v1.47/images/registry.example.com/team/web-api/push?tag=1');
    expect(none.status).toBe(403);
    expect(none.body).toMatch(/no container registry is configured/);

    const withReg = new DeployDockerProxy({
      daemonSocket: join(dir, 'daemon.sock'),
      socketPath: join(dir, 'r.sock'),
      target,
      registry: access,
    });
    await withReg.start();
    try {
      const push = await call(
        withReg.socketPath,
        'POST',
        '/v1.47/images/registry.example.com/team/web-api/push?tag=abc',
      );
      expect(push.status).toBe(200);
      expect(auths.get('POST /images/registry.example.com/team/web-api/push?tag=abc')).toBe(auth);
      // Another project's prefix or another registry: refused before the daemon.
      for (const name of [
        'registry.example.com/team/other-api',
        'docker.io/library/nginx',
        'registry.example.com/team/web-a/b',
      ]) {
        const r = await call(withReg.socketPath, 'POST', `/v1.47/images/${name}/push?tag=1`);
        expect(r.status).toBe(403);
        expect(r.body).toMatch(/not one of the project's registry images/);
      }
      expect(seen.filter((x) => x.includes('/push'))).toHaveLength(1);
      // Pulls of the project's images carry the login; other pulls stay anonymous (the caller's own header).
      await call(
        withReg.socketPath,
        'POST',
        '/v1.47/images/create?fromImage=registry.example.com%2Fteam%2Fweb-api&tag=abc',
      );
      expect(auths.get('POST /images/create?fromImage=registry.example.com%2Fteam%2Fweb-api&tag=abc')).toBe(auth);
      await call(withReg.socketPath, 'POST', '/v1.47/images/create?fromImage=nginx&tag=1');
      expect(auths.get('POST /images/create?fromImage=nginx&tag=1')).toBeUndefined();
    } finally {
      await withReg.close();
    }
  });
});
