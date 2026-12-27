// The run socket proxy against a fake daemon on a unix socket (VM-109): streamed answers send their headers at once
// (`docker run -d` waits for the headers of `POST /containers/{id}/wait` before it starts the container), a run removes
// its own network although its container joined it, and run-end cleanup detaches every endpoint before removing.
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ownedLabelFilter } from './proxy-policy.js';
import { RunDockerProxy } from './socket-proxy.js';

const RUN_ID = '01M8PROXYTEST0000000000000';
const RUN_CONTAINER = 'vibem-run-proxytest';
const OWNED = Object.fromEntries(ownedLabelFilter(RUN_ID).map((l) => l.split('=') as [string, string]));

interface FakeImage {
  Id: string;
  RepoTags: string[];
  Labels: Record<string, string>;
}

interface FakeDaemon {
  server: Server;
  calls: string[];
  /** Images by id (VM-884). */
  images: Map<string, FakeImage>;
  /** Containers attached per network id. */
  attached: Map<string, Set<string>>;
  /** Releases the held body of a wait. */
  releaseWait: () => void;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let text = '';
    req.on('data', (d: Buffer) => (text += d.toString('utf8')));
    req.on('end', () => resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {}));
  });
}

async function fakeDaemon(socketPath: string): Promise<FakeDaemon> {
  const calls: string[] = [];
  const attached = new Map<string, Set<string>>([['net1', new Set([RUN_CONTAINER, 'abc123runcontainerid'])]]);
  const images = new Map<string, FakeImage>([
    // A shared base the node pulled, an image the run built, one it built and keeps, and another run's.
    ['sha256:base', { Id: 'sha256:base', RepoTags: ['alpine:3.20'], Labels: {} }],
    ['sha256:mine', { Id: 'sha256:mine', RepoTags: ['app:test', 'app:latest'], Labels: OWNED }],
    ['sha256:kept', { Id: 'sha256:kept', RepoTags: ['app:keep'], Labels: { ...OWNED, 'vibem.keep': 'true' } }],
    [
      'sha256:other',
      { Id: 'sha256:other', RepoTags: ['other:1'], Labels: { ...OWNED, 'vibem.run': '01M8OTHERRUN00000000000000' } },
    ],
  ]);
  const norm = (r: string) => (r.includes(':') ? r : `${r}:latest`);
  const findImage = (ref: string) =>
    images.get(ref) ?? [...images.values()].find((i) => i.RepoTags.includes(norm(ref)));
  let release = () => undefined as void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://docker');
      const path = decodeURIComponent(url.pathname.replace(/^\/v\d+\.\d+/, ''));
      calls.push(`${req.method} ${path}${url.search}`);
      let m: RegExpExecArray | null;
      if (req.method === 'GET' && path === '/images/json') {
        const want = (JSON.parse(url.searchParams.get('filters') ?? '{}') as { label?: string[] }).label ?? [];
        const list = [...images.values()].filter((i) =>
          want.every((l) => i.Labels[l.split('=')[0]!] === l.split('=')[1]),
        );
        return json(res, 200, list);
      }
      if (req.method === 'POST' && path === '/build') {
        for await (const _ of req) void _;
        res.writeHead(200, { 'content-type': 'application/json' });
        // Two stages: only the last image gets the labels (as dockerd's classic builder does).
        images.set('final0final0', { Id: 'final0final0', RepoTags: ['built:1'], Labels: OWNED });
        const out = [
          'Step 1/3 : FROM alpine:3.20 AS a',
          ' ---> ba5eba5eba5e',
          'Step 2/3 : RUN make',
          ' ---> 57a6e157a6e1',
        ];
        images.set('57a6e157a6e1', { Id: '57a6e157a6e1', RepoTags: [], Labels: {} });
        images.set('ba5eba5eba5e', { Id: 'ba5eba5eba5e', RepoTags: [], Labels: {} });
        for (const l of out) res.write(`${JSON.stringify({ stream: `${l}\n` })}\r\n`);
        return void res.end(`${JSON.stringify({ aux: { ID: 'sha256:final' } })}\r\n`);
      }
      if ((m = /^\/images\/(.+)\/json$/.exec(path)) && req.method === 'GET') {
        const i = findImage(m[1]!);
        return i
          ? json(res, 200, { Id: i.Id, RepoTags: i.RepoTags, Config: { Labels: i.Labels } })
          : json(res, 404, {});
      }
      if ((m = /^\/images\/(.+)\/tag$/.exec(path)) && req.method === 'POST') {
        const i = findImage(m[1]!);
        if (!i) return json(res, 404, {});
        const tag = `${url.searchParams.get('repo')}:${url.searchParams.get('tag') || 'latest'}`;
        for (const o of images.values()) o.RepoTags = o.RepoTags.filter((t) => t !== tag);
        i.RepoTags.push(tag);
        res.writeHead(201);
        return void res.end();
      }
      if ((m = /^\/images\/(.+)$/.exec(path)) && req.method === 'DELETE') {
        const i = findImage(m[1]!);
        if (!i) return json(res, 404, {});
        const byTag = i.RepoTags.includes(norm(m[1]!));
        if (byTag && i.RepoTags.length > 1 && url.searchParams.get('force') !== '1') {
          i.RepoTags = i.RepoTags.filter((t) => t !== norm(m![1]!));
        } else images.delete(i.Id);
        return json(res, 200, [{ Untagged: m[1] }]);
      }
      if (req.method === 'GET' && /^\/containers\/[^/]+\/json$/.test(path)) {
        return json(res, 200, { Id: 'c1', Config: { Labels: OWNED } });
      }
      if (req.method === 'POST' && /^\/containers\/[^/]+\/wait$/.test(path)) {
        // Like dockerd: the headers go out at once, the body when the container exits.
        res.writeHead(200, { 'content-type': 'application/json' });
        res.flushHeaders();
        await held;
        return void res.end(JSON.stringify({ StatusCode: 0 }));
      }
      if (req.method === 'GET' && path === '/networks') return json(res, 200, [{ Id: 'net1' }]);
      if (req.method === 'GET' && path === '/containers/json') return json(res, 200, []);
      if (req.method === 'GET' && path === '/volumes') return json(res, 200, { Volumes: [] });
      if ((m = /^\/networks\/([^/]+)$/.exec(path)) && req.method === 'GET') {
        const containers = Object.fromEntries([...(attached.get(m[1]!) ?? [])].map((c) => [c, {}]));
        return json(res, 200, { Id: m[1], Labels: OWNED, Containers: containers });
      }
      if ((m = /^\/networks\/([^/]+)\/disconnect$/.exec(path)) && req.method === 'POST') {
        const body = await readJson(req);
        attached.get(m[1]!)?.delete(String(body.Container));
        return json(res, 200, null);
      }
      if ((m = /^\/networks\/([^/]+)$/.exec(path)) && req.method === 'DELETE') {
        if (attached.get(m[1]!)?.size) return json(res, 403, { message: 'network has active endpoints' });
        attached.delete(m[1]!);
        res.writeHead(204);
        return void res.end();
      }
      json(res, 404, { message: `fake daemon: ${req.method} ${path}` });
    })();
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return { server, calls, images, attached, releaseWait: () => release() };
}

/** A request through the proxy; resolves on the answer's headers. */
function call(socketPath: string, method: string, path: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path }, resolve);
    req.on('error', reject);
    req.end();
  });
}

describe('RunDockerProxy (VM-109)', () => {
  let dir: string;
  let daemon: FakeDaemon;
  let proxy: RunDockerProxy;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-proxy-'));
    daemon = await fakeDaemon(join(dir, 'daemon.sock'));
    proxy = new RunDockerProxy({
      daemonSocket: join(dir, 'daemon.sock'),
      socketPath: join(dir, 'run.sock'),
      run: {
        runId: RUN_ID,
        projectId: '01M8PROJECT000000000000000',
        network: 'bridge',
        restricted: false,
        memLimitMb: 512,
      },
      runContainer: RUN_CONTAINER,
    });
    await proxy.start();
  });

  afterEach(async () => {
    daemon.releaseWait();
    await proxy.close();
    daemon.server.closeAllConnections();
    await new Promise<void>((resolve) => daemon.server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('sends the headers of a long poll before its body (docker run -d waits for them before the start)', async () => {
    const headers = call(proxy.socketPath, 'POST', '/v1.56/containers/c1/wait?condition=next-exit');
    const timeout = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 2000));
    const res = await Promise.race([headers, timeout]);
    expect(res).not.toBe('timeout');
    expect((res as IncomingMessage).statusCode).toBe(200);
    daemon.releaseWait();
    const body = await new Promise<string>((resolve) => {
      let text = '';
      (res as IncomingMessage).on('data', (d: Buffer) => (text += d.toString('utf8')));
      (res as IncomingMessage).on('end', () => resolve(text));
    });
    expect(JSON.parse(body)).toEqual({ StatusCode: 0 });
  });

  it('removes its own network although the run container joined it', async () => {
    daemon.attached.get('net1')!.delete('abc123runcontainerid');
    const res = await call(proxy.socketPath, 'DELETE', '/v1.56/networks/net1');
    expect(res.statusCode).toBe(204);
    expect(daemon.calls).toContain('POST /networks/net1/disconnect');
    expect(daemon.attached.has('net1')).toBe(false);
  });

  it('run-end cleanup detaches every endpoint (also a run container under another name) and removes the network', async () => {
    const out = await proxy.cleanup();
    expect(out).toMatchObject({ networks: 1, errors: [] });
    expect(daemon.attached.has('net1')).toBe(false);
  });

  describe('images (VM-884)', () => {
    it('removes images the run built, by tag or id, and refuses shared and other runs’ images', async () => {
      expect((await call(proxy.socketPath, 'DELETE', '/v1.56/images/app:test')).statusCode).toBe(200);
      expect(daemon.images.get('sha256:mine')?.RepoTags).toEqual(['app:latest']);
      expect((await call(proxy.socketPath, 'DELETE', '/v1.56/images/sha256:mine?force=1')).statusCode).toBe(200);
      expect(daemon.images.has('sha256:mine')).toBe(false);
      expect((await call(proxy.socketPath, 'DELETE', '/v1.56/images/alpine:3.20?force=1')).statusCode).toBe(403);
      expect((await call(proxy.socketPath, 'DELETE', '/v1.56/images/sha256:base')).statusCode).toBe(403);
      expect((await call(proxy.socketPath, 'DELETE', '/v1.56/images/other:1')).statusCode).toBe(403);
      expect((await call(proxy.socketPath, 'DELETE', '/v1.56/images/nope:1')).statusCode).toBe(404);
      expect(daemon.images.has('sha256:base')).toBe(true);
      expect(daemon.images.has('sha256:other')).toBe(true);
    });

    it('untags a tag it put on a shared image, never removes the image, and never moves a foreign tag', async () => {
      expect((await call(proxy.socketPath, 'POST', '/v1.56/images/alpine:3.20/tag?repo=mybase&tag=1')).statusCode).toBe(
        201,
      );
      expect([...proxy.createdTags]).toEqual(['mybase:1']);
      // Moving the node's tag onto another image is refused; re-tagging its own tag is fine.
      expect((await call(proxy.socketPath, 'POST', '/v1.56/images/app:test/tag?repo=alpine&tag=3.20')).statusCode).toBe(
        403,
      );
      expect((await call(proxy.socketPath, 'POST', '/v1.56/images/alpine:3.20/tag?repo=mybase&tag=1')).statusCode).toBe(
        201,
      );
      const res = await call(proxy.socketPath, 'DELETE', '/v1.56/images/mybase:1?force=1');
      expect(res.statusCode).toBe(200);
      expect(daemon.calls).toContain('DELETE /images/mybase:1?noprune=1');
      expect(daemon.images.get('sha256:base')?.RepoTags).toEqual(['alpine:3.20']);
      expect(proxy.createdTags.size).toBe(0);
      // Its tag again, now as the image's only name (the node's tag was removed meanwhile): untagging would delete it.
      await call(proxy.socketPath, 'POST', '/v1.56/images/alpine:3.20/tag?repo=mybase&tag=1');
      daemon.images.get('sha256:base')!.RepoTags = ['mybase:1'];
      expect((await call(proxy.socketPath, 'DELETE', '/v1.56/images/mybase:1')).statusCode).toBe(409);
      expect(daemon.images.has('sha256:base')).toBe(true);
    });

    it('run end removes its images and tags, keeps vibem.keep=true and leaves shared images alone', async () => {
      await call(proxy.socketPath, 'POST', '/v1.56/images/alpine:3.20/tag?repo=mybase');
      expect(daemon.images.get('sha256:base')?.RepoTags).toEqual(['alpine:3.20', 'mybase:latest']);
      const out = await proxy.cleanup();
      expect(out).toMatchObject({ images: 1, tags: 1, kept: 1, errors: [] });
      expect([...daemon.images.keys()].sort()).toEqual(['sha256:base', 'sha256:kept', 'sha256:other']);
      expect(daemon.images.get('sha256:base')?.RepoTags).toEqual(['alpine:3.20']);
    });
  });

  describe('what builds leave without a label (VM-3077)', () => {
    const read = async (res: IncomingMessage) => {
      let text = '';
      for await (const d of res) text += String(d);
      return text;
    };

    it('removes step containers also of a failed build, and at run end the stages it built', async () => {
      const res = await call(proxy.socketPath, 'POST', '/v1.45/build?t=built:1&rm=0');
      expect(await read(res)).toContain('Step 2/3');
      const query = new URLSearchParams(daemon.calls.find((c) => c.startsWith('POST /build'))!.split('?')[1]);
      expect([query.get('rm'), query.get('forcerm')]).toEqual(['1', '1']);
      const out = await proxy.cleanup();
      expect(out).toMatchObject({ stages: 1, errors: [] });
      expect(daemon.images.has('57a6e157a6e1')).toBe(false);
      expect(daemon.images.has('final0final0')).toBe(false);
      // The base image is not the build's.
      expect(daemon.images.has('ba5eba5eba5e')).toBe(true);
    });

    it('a quiet build answers the image id only, and its stages are known too', async () => {
      const res = await call(proxy.socketPath, 'POST', '/v1.45/build?q=1');
      expect(await read(res)).toBe('{"stream":"sha256:final\\n"}\r\n');
      expect(proxy.buildImages).toContainEqual({ id: '57a6e157a6e1', built: true });
      await proxy.cleanup();
    });
  });
});
