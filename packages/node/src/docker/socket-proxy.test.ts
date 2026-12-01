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

interface FakeDaemon {
  server: Server;
  calls: string[];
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
  let release = () => undefined as void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const server = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? '/').replace(/^\/v\d+\.\d+/, '').replace(/\?.*$/, '');
      calls.push(`${req.method} ${path}`);
      let m: RegExpExecArray | null;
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
  return { server, calls, attached, releaseWait: () => release() };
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
});
