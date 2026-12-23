/**
 * Deploy-target Docker socket (VM-230): a unix socket the node mounts into a deployment container of a node deploy
 * target (`deploy-targets.ts`) as `/var/run/docker.sock`. It forwards the Docker Engine API to the node's daemon
 * within the target's compose project (`deploy-policy.ts`): listings and events filtered to the project's label,
 * every object a request names inspected first (another project's object is "not found"), creates checked. Unlike the
 * run proxy it injects no labels and removes nothing at the end: what a deploy starts is meant to keep running.
 * No HTTP upgrades (attach, exec) and no BuildKit sessions (`DOCKER_BUILDKIT=0`).
 * With the project's registry access (task VM-208) pushes and pulls of `<prefix><image>:<tag>` get the registry login
 * as `X-Registry-Auth` from the node: the deploy container never holds the credential, and it cannot push elsewhere.
 */
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Duplex } from 'node:stream';
import {
  checkBuildQuery,
  checkContainerCreate,
  checkImagePush,
  checkImageRemove,
  checkImageTag,
  checkNetworkCreate,
  checkVolumeCreate,
  classifyDeploy,
  deployFilters,
  inRegistryPrefix,
  ownContainer,
  ownNetwork,
  ownVolume,
} from './deploy-policy.js';
import type { DeployTarget } from './deploy-targets.js';
import {
  canonicalBody,
  CONTAINER_CREATE,
  NETWORK_CREATE,
  ProxyDenied,
  refuseFormBody,
  VOLUME_CREATE,
  type BodyShape,
} from './proxy-policy.js';
import type { RegistryAccess } from '@vibem/shared';

const BODY_MAX = 1024 * 1024;
const CREATE_SHAPES = { container: CONTAINER_CREATE, network: NETWORK_CREATE, volume: VOLUME_CREATE };

export interface DeployDockerProxyOptions {
  daemonSocket: string;
  socketPath: string;
  target: DeployTarget;
  /** The project's registry access (task VM-208): pushes into its prefix, logged in pushes and pulls. */
  registry?: RegistryAccess;
  log?: (msg: string) => void;
}

/**
 * `X-Registry-Auth` of a registry login: URL-safe base64 **with padding** of the JSON. The daemon decodes it with Go's
 * padded `base64.URLEncoding`; unpadded base64url loses the last quantum whenever the JSON's length is not a multiple
 * of 3, and a pull then silently goes out without credentials ("no basic auth credentials", task VM-532).
 */
export function registryAuthHeader(r: Pick<RegistryAccess, 'registry' | 'username' | 'password'>): string {
  return Buffer.from(JSON.stringify({ username: r.username, password: r.password, serveraddress: r.registry }))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

interface DaemonReply {
  status: number;
  body: unknown;
}

type Labels = Record<string, string> | null;

export class DeployDockerProxy {
  private server: Server | undefined;
  private readonly sockets = new Set<Socket | Duplex>();

  constructor(private readonly opts: DeployDockerProxyOptions) {}

  get socketPath(): string {
    return this.opts.socketPath;
  }

  async start(): Promise<void> {
    await mkdir(dirname(this.opts.socketPath), { recursive: true });
    await rm(this.opts.socketPath, { force: true });
    const server = createServer((req, res) => {
      void this.handle(req, res).catch((err: unknown) => this.fail(res, err));
    });
    server.on('upgrade', (_req: IncomingMessage, socket: Duplex) => {
      const body = JSON.stringify({ message: 'attach and exec are not allowed for deployments' });
      socket.end(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n` +
          `Connection: close\r\n\r\n${body}`,
      );
    });
    server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.opts.socketPath, () => resolve());
    });
    await chmod(this.opts.socketPath, 0o600);
    this.server = server;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const s of this.sockets) s.destroy();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(this.opts.socketPath, { force: true });
  }

  private daemon(method: string, path: string): Promise<DaemonReply> {
    return new Promise((resolve, reject) => {
      const req = request({ socketPath: this.opts.daemonSocket, method, path, timeout: 60_000 }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => (text += d));
        res.on('end', () => {
          let parsed: unknown = text;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            // plain text
          }
          resolve({ status: res.statusCode ?? 500, body: parsed });
        });
      });
      req.on('timeout', () => req.destroy(new Error('docker daemon timed out')));
      req.on('error', reject);
      req.end();
    });
  }

  /** Labels of a container/network/volume, or null when it does not exist. */
  private async labels(
    kind: 'containers' | 'networks' | 'volumes',
    id: string,
  ): Promise<{ name: string; labels: Labels } | null> {
    const r = await this.daemon('GET', `/${kind}/${encodeURIComponent(id)}${kind === 'containers' ? '/json' : ''}`);
    if (r.status !== 200) return null;
    const b = r.body as { Name?: string; Config?: { Labels?: Labels }; Labels?: Labels } | null;
    return { name: (b?.Name ?? '').replace(/^\//, ''), labels: b?.Config?.Labels ?? b?.Labels ?? {} };
  }

  private fail(res: ServerResponse, err: unknown): void {
    const denied = err instanceof ProxyDenied;
    if (!denied) this.opts.log?.(`deploy docker proxy: ${(err as Error).message}`);
    if (res.headersSent) return void res.destroy();
    res.writeHead(denied ? err.status : 502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: denied ? err.message : `deploy docker proxy: ${(err as Error).message}` }));
  }

  /** The JSON body of a request, field names as the policy reads them (`canonicalBody`). */
  private async readBody(req: IncomingMessage, shape: BodyShape): Promise<Record<string, unknown>> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const c of req as AsyncIterable<Buffer>) {
      size += c.length;
      if (size > BODY_MAX) throw new ProxyDenied('request body too large', 413);
      chunks.push(c);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text.trim()) return {};
    let body: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      // below
    }
    if (!body) throw new ProxyDenied('invalid JSON body', 400);
    return canonicalBody(body, shape);
  }

  /** Pipes the request (or a JSON body read before) to the daemon and the answer back, headers at once. */
  private forward(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    body?: Record<string, unknown>,
    extraHeaders: Record<string, string> = {},
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const headers = { ...req.headers, ...extraHeaders };
      delete headers.host;
      let data: string | undefined;
      if (body !== undefined) {
        data = JSON.stringify(body);
        headers['content-type'] = 'application/json';
        headers['content-length'] = String(Buffer.byteLength(data));
        delete headers['transfer-encoding'];
      } else refuseFormBody(req.headers['content-type']);
      const preq = request({ socketPath: this.opts.daemonSocket, method: req.method, path, headers }, (pres) => {
        res.writeHead(pres.statusCode ?? 500, pres.headers);
        // Long polls (wait, events, logs -f) answer their headers before their body (VM-109).
        res.flushHeaders();
        pres.pipe(res);
        pres.on('end', resolve);
        pres.on('error', reject);
      });
      preq.on('error', reject);
      res.on('close', () => preq.destroy());
      if (data !== undefined) preq.end(data);
      else req.pipe(preq);
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://docker');
    const version = /^\/v\d+\.\d+(?=\/)/.exec(url.pathname)?.[0] ?? '';
    const path = url.pathname.slice(version.length) || '/';
    const route = classifyDeploy(req.method ?? 'GET', path);
    const t = this.opts.target;
    const q = url.searchParams;
    const target = (query: URLSearchParams = q) => `${version}${path}${query.size ? `?${query}` : ''}`;
    const registry = this.opts.registry;
    switch (route.kind) {
      case 'pass': {
        // A pull of the project's registry images gets the node's login (task VM-208).
        const from = path === '/images/create' && req.method === 'POST' ? q.get('fromImage') : null;
        const ref = from && q.get('tag') && !from.includes('@') ? `${from}:${q.get('tag')}` : from;
        if (registry && ref && inRegistryPrefix(ref, registry.prefix)) {
          return this.forward(req, res, target(), undefined, { 'x-registry-auth': registryAuthHeader(registry) });
        }
        return this.forward(req, res, target());
      }
      case 'image-push':
        checkImagePush(route.name, registry?.prefix);
        return this.forward(req, res, target(), undefined, { 'x-registry-auth': registryAuthHeader(registry!) });
      case 'list':
      case 'events': {
        const scoped = new URLSearchParams(q);
        scoped.set('filters', deployFilters(q.get('filters'), t));
        return this.forward(req, res, target(scoped));
      }
      case 'build':
        checkBuildQuery(q, t);
        return this.forward(req, res, target());
      case 'image-tag':
        checkImageTag(q, t);
        return this.forward(req, res, target());
      case 'image-remove':
        checkImageRemove(route.name, t);
        return this.forward(req, res, target());
      case 'create': {
        const body = await this.readBody(req, CREATE_SHAPES[route.resource]);
        if (route.resource === 'network') checkNetworkCreate(body, t);
        else if (route.resource === 'volume') checkVolumeCreate(body, t);
        else {
          // Labels of the volumes and networks the container names, looked up before the (synchronous) check.
          const hc = (body.HostConfig ?? {}) as {
            Binds?: unknown[];
            Mounts?: { Source?: string; Type?: string }[];
            NetworkMode?: string;
          };
          const ep = Object.keys(
            ((body.NetworkingConfig ?? {}) as { EndpointsConfig?: Record<string, unknown> }).EndpointsConfig ?? {},
          );
          const vols = new Map<string, Labels>();
          const nets = new Map<string, Labels>();
          const volNames = [
            ...(Array.isArray(hc.Binds) ? hc.Binds.map((b) => String(b).split(':')[0] ?? '') : []),
            ...(Array.isArray(hc.Mounts) ? hc.Mounts.filter((m) => m.Type !== 'bind').map((m) => m.Source ?? '') : []),
          ].filter((v) => v && !v.startsWith('/'));
          for (const v of volNames) vols.set(v, (await this.labels('volumes', v))?.labels ?? null);
          for (const n of [hc.NetworkMode ?? '', ...ep]) {
            if (n && !['default', 'bridge', 'none'].includes(n))
              nets.set(n, (await this.labels('networks', n))?.labels ?? null);
          }
          checkContainerCreate(body, q.get('name'), t, {
            volumeLabels: (v) => vols.get(v) ?? null,
            networkLabels: (n) => nets.get(n) ?? null,
          });
        }
        return this.forward(req, res, target(), body);
      }
      case 'container': {
        const c = await this.labels('containers', route.id);
        if (!c || !ownContainer(c.labels, t)) throw new ProxyDenied(`No such container: ${route.id}`, 404);
        return this.forward(req, res, target());
      }
      case 'network': {
        const n = await this.labels('networks', route.id);
        if (!n || !ownNetwork(n.name, n.labels, t)) throw new ProxyDenied(`network ${route.id} not found`, 404);
        return this.forward(req, res, target());
      }
      case 'volume': {
        const v = await this.labels('volumes', route.name);
        if (!v || !ownVolume(route.name, v.labels, t)) throw new ProxyDenied(`get ${route.name}: no such volume`, 404);
        return this.forward(req, res, target());
      }
    }
  }
}
