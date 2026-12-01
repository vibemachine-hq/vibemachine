/**
 * Docker-in-run socket proxy (SPEC §12/§17.28, tasks 97/181): a unix socket, mounted into a run container as
 * `/var/run/docker.sock` when `docker_in_run.enabled`, that forwards a filtered Docker Engine API to the node's daemon.
 * The run sees and touches only objects labelled with its run (listings and events are scoped, everything else is
 * checked by inspecting it first — a foreign object is "not found"), creates are rewritten by `proxy-policy.ts`, and
 * networks it creates are joined by the run container so it reaches the stack by service name. At run end `cleanup()`
 * removes the run's containers, networks and volumes. Streams (logs, events, build contexts) are piped; attach and
 * exec start (HTTP upgrade) are spliced raw after the ownership check.
 */
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Duplex } from 'node:stream';
import {
  classify,
  isOwned,
  ownedLabelFilter,
  ProxyDenied,
  rewriteBuildQuery,
  rewriteContainerCreate,
  rewriteNetworkCreate,
  rewriteVolumeCreate,
  scopedFilters,
  type ProxyRun,
} from './proxy-policy.js';

const BODY_MAX = 1024 * 1024;

export interface RunDockerProxyOptions {
  /** The node's Docker daemon socket. */
  daemonSocket: string;
  /** Where the proxy listens (bind-mounted into the run container). */
  socketPath: string;
  run: ProxyRun;
  /** The run container's name: joined to networks the run creates. */
  runContainer: string;
  log?: (msg: string) => void;
}

interface DaemonReply {
  status: number;
  body: unknown;
}

export class RunDockerProxy {
  private server: Server | undefined;
  private readonly sockets = new Set<Socket | Duplex>();

  constructor(private readonly opts: RunDockerProxyOptions) {}

  get socketPath(): string {
    return this.opts.socketPath;
  }

  async start(): Promise<void> {
    await mkdir(dirname(this.opts.socketPath), { recursive: true });
    await rm(this.opts.socketPath, { force: true });
    const server = createServer((req, res) => {
      void this.handle(req, res).catch((err: unknown) => this.fail(res, err));
    });
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      void this.upgrade(req, socket, head).catch((err: unknown) => {
        const denied = err instanceof ProxyDenied;
        const status = denied ? err.status : 502;
        const body = JSON.stringify({ message: denied ? err.message : `docker proxy: ${(err as Error).message}` });
        socket.end(
          `HTTP/1.1 ${status} ${denied ? 'Forbidden' : 'Bad Gateway'}\r\nContent-Type: application/json\r\n` +
            `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      });
    });
    server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.opts.socketPath, () => resolve());
    });
    // The run's user owns the session dir (the node's uid): nobody else needs the socket.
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

  /** Removes everything the run created through the proxy (run end). Never throws. */
  async cleanup(): Promise<{ containers: number; networks: number; volumes: number; errors: string[] }> {
    const label = encodeURIComponent(JSON.stringify({ label: ownedLabelFilter(this.opts.run.runId) }));
    const out = { containers: 0, networks: 0, volumes: 0, errors: [] as string[] };
    const tryDo = async (what: string, fn: () => Promise<DaemonReply>) => {
      const r = await fn().catch((err: Error) => ({ status: 599, body: { message: err.message } }));
      if (r.status >= 300 && r.status !== 404) {
        out.errors.push(`${what}: ${(r.body as { message?: string } | null)?.message ?? r.status}`);
        return false;
      }
      return r.status < 300;
    };
    const containers = await this.daemon('GET', `/containers/json?all=1&filters=${label}`).catch(() => null);
    for (const c of (containers?.body as { Id: string }[] | undefined) ?? []) {
      if (
        await tryDo(`container ${c.Id.slice(0, 12)}`, () => this.daemon('DELETE', `/containers/${c.Id}?force=1&v=1`))
      ) {
        out.containers++;
      }
    }
    const networks = await this.daemon('GET', `/networks?filters=${label}`).catch(() => null);
    for (const n of (networks?.body as { Id: string }[] | undefined) ?? []) {
      // Whatever is still attached leaves first (the run container, under whatever name; the run's own containers are
      // gone already) — else the daemon refuses with "active endpoints" and the network outlives the run (VM-109).
      const inspect = await this.daemon('GET', `/networks/${n.Id}`).catch(() => null);
      const attached = Object.keys(
        (inspect?.body as { Containers?: Record<string, unknown> } | null)?.Containers ?? {},
      );
      for (const container of new Set([this.opts.runContainer, ...attached])) {
        await this.daemon('POST', `/networks/${n.Id}/disconnect`, { Container: container, Force: true }).catch(
          () => undefined,
        );
      }
      if (await tryDo(`network ${n.Id.slice(0, 12)}`, () => this.daemon('DELETE', `/networks/${n.Id}`))) out.networks++;
    }
    const volumes = await this.daemon('GET', `/volumes?filters=${label}`).catch(() => null);
    for (const v of (volumes?.body as { Volumes?: { Name: string }[] } | undefined)?.Volumes ?? []) {
      if (await tryDo(`volume ${v.Name}`, () => this.daemon('DELETE', `/volumes/${encodeURIComponent(v.Name)}`))) {
        out.volumes++;
      }
    }
    return out;
  }

  // --- the daemon side -------------------------------------------------------------------------------------------

  /** A JSON call to the daemon. */
  private daemon(method: string, path: string, body?: unknown): Promise<DaemonReply> {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = request(
        {
          socketPath: this.opts.daemonSocket,
          method,
          path,
          headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {},
          timeout: 60_000,
        },
        (res) => {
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
        },
      );
      req.on('timeout', () => req.destroy(new Error('docker daemon timed out')));
      req.on('error', reject);
      req.end(data);
    });
  }

  private labelsOf(body: unknown): Record<string, string> {
    const b = body as { Config?: { Labels?: Record<string, string> }; Labels?: Record<string, string> } | null;
    return b?.Config?.Labels ?? b?.Labels ?? {};
  }

  /** Created by this run through the proxy — not the run container itself, nor its browsers/terminals (task 506). */
  private mine(labels: Record<string, string>): boolean {
    return isOwned(labels, this.opts.run.runId);
  }

  /** The run's container (by id or name), else "no such container" — foreign containers do not exist for the run. */
  private async ownContainer(id: string): Promise<{ Id: string; HostConfig?: { Memory?: number } }> {
    const r = await this.daemon('GET', `/containers/${encodeURIComponent(id)}/json`);
    if (r.status === 200 && this.mine(this.labelsOf(r.body))) return r.body as { Id: string };
    throw new ProxyDenied(`No such container: ${id}`, 404);
  }

  private async ownNetwork(id: string): Promise<boolean> {
    if (id === this.opts.run.network) return true;
    const r = await this.daemon('GET', `/networks/${encodeURIComponent(id)}`);
    return r.status === 200 && this.mine(this.labelsOf(r.body));
  }

  // --- requests ----------------------------------------------------------------------------------------------------

  private fail(res: ServerResponse, err: unknown): void {
    const denied = err instanceof ProxyDenied;
    if (!denied) this.opts.log?.(`docker proxy: ${(err as Error).message}`);
    if (res.headersSent) return void res.destroy();
    res.writeHead(denied ? err.status : 502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: denied ? err.message : `docker proxy: ${(err as Error).message}` }));
  }

  private async readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const c of req as AsyncIterable<Buffer>) {
      size += c.length;
      if (size > BODY_MAX) throw new ProxyDenied('request body too large', 413);
      chunks.push(c);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text.trim()) return {};
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // below
    }
    throw new ProxyDenied('invalid JSON body', 400);
  }

  /** Pipes a request to the daemon (optionally with a new path/body) and the answer back. */
  private forward(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    body?: Record<string, unknown>,
    onAnswer?: (status: number, body: unknown) => Promise<void>,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const headers = { ...req.headers };
      delete headers.host;
      let data: string | undefined;
      if (body !== undefined) {
        data = JSON.stringify(body);
        headers['content-type'] = 'application/json';
        headers['content-length'] = String(Buffer.byteLength(data));
        delete headers['transfer-encoding'];
      }
      const preq = request({ socketPath: this.opts.daemonSocket, method: req.method, path, headers }, (pres) => {
        if (onAnswer) {
          // Small JSON answers the proxy acts on (creates): read, act, then answer the client.
          let text = '';
          pres.setEncoding('utf8');
          pres.on('data', (d: string) => (text += d));
          pres.on('end', () => {
            let parsed: unknown = null;
            try {
              parsed = text ? JSON.parse(text) : null;
            } catch {
              // not JSON
            }
            void onAnswer(pres.statusCode ?? 500, parsed)
              .catch((err: Error) => this.opts.log?.(`docker proxy: ${err.message}`))
              .finally(() => {
                res.writeHead(pres.statusCode ?? 500, pres.headers);
                res.end(text);
                resolve();
              });
          });
          return;
        }
        res.writeHead(pres.statusCode ?? 500, pres.headers);
        // Sent now, not with the first body chunk: long polls answer their headers at once and the body only when
        // something happens — `docker run -d` (CLI 29+) waits for the headers of `POST /containers/{id}/wait` before
        // it starts the container, so holding them back hung it in `created` forever (VM-109).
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
    const route = classify(req.method ?? 'GET', path);
    const run = this.opts.run;
    const q = url.searchParams;
    const target = (p = path, query: URLSearchParams = q) => `${version}${p}${query.size ? `?${query}` : ''}`;
    switch (route.kind) {
      case 'pass':
        return this.forward(req, res, target());
      case 'list':
      case 'events': {
        const scoped = new URLSearchParams(q);
        scoped.set('filters', scopedFilters(q.get('filters'), run.runId));
        return this.forward(req, res, target(path, scoped));
      }
      case 'build':
        return this.forward(req, res, target(path, rewriteBuildQuery(q, run)));
      case 'create': {
        const body = await this.readBody(req);
        if (route.resource === 'volume') return this.forward(req, res, target(), rewriteVolumeCreate(body, run));
        if (route.resource === 'network') {
          // The run container joins the networks of its stack, so it reaches services by name.
          return this.forward(req, res, target(), rewriteNetworkCreate(body, run), async (status, answer) => {
            const id = (answer as { Id?: string } | null)?.Id;
            if (status !== 201 || !id) return;
            const r = await this.daemon('POST', `/networks/${id}/connect`, { Container: this.opts.runContainer });
            if (r.status >= 300)
              this.opts.log?.(`docker proxy: joining network ${id.slice(0, 12)} failed (${r.status})`);
          });
        }
        return this.createContainer(req, res, body, target());
      }
      case 'container': {
        const own = await this.ownContainer(route.id);
        if (route.action === 'exec') {
          const body = await this.readBody(req);
          if (body.Privileged) throw new ProxyDenied('privileged exec is not allowed');
          return this.forward(req, res, target(`/containers/${own.Id}/exec`), body);
        }
        return this.forward(req, res, target());
      }
      case 'exec': {
        const r = await this.daemon('GET', `/exec/${encodeURIComponent(route.id)}/json`);
        const containerId = (r.body as { ContainerID?: string } | null)?.ContainerID;
        if (r.status !== 200 || !containerId) throw new ProxyDenied(`No such exec instance: ${route.id}`, 404);
        await this.ownContainer(containerId);
        return this.forward(req, res, target());
      }
      case 'network': {
        if (!(await this.ownNetwork(route.id)) || (route.action !== 'inspect' && route.id === run.network)) {
          throw new ProxyDenied(`network ${route.id} not found`, 404);
        }
        if (route.action === 'remove') {
          // The run container joined the network when the run created it (above), so the daemon would refuse to remove
          // it ("active endpoints"): it leaves first. The run itself may not disconnect its own container (VM-109).
          await this.daemon('POST', `/networks/${encodeURIComponent(route.id)}/disconnect`, {
            Container: this.opts.runContainer,
            Force: true,
          }).catch(() => undefined);
          return this.forward(req, res, target());
        }
        if (route.action === 'connect' || route.action === 'disconnect') {
          const body = await this.readBody(req);
          await this.ownContainer(String(body.Container ?? ''));
          return this.forward(req, res, target(), body);
        }
        return this.forward(req, res, target());
      }
      case 'volume': {
        const r = await this.daemon('GET', `/volumes/${encodeURIComponent(route.name)}`);
        if (r.status !== 200 || !this.mine(this.labelsOf(r.body))) {
          throw new ProxyDenied(`get ${route.name}: no such volume`, 404);
        }
        return this.forward(req, res, target());
      }
    }
  }

  private async createContainer(
    req: IncomingMessage,
    res: ServerResponse,
    body: Record<string, unknown>,
    path: string,
  ): Promise<void> {
    const run = this.opts.run;
    const label = encodeURIComponent(JSON.stringify({ label: ownedLabelFilter(run.runId) }));
    // Memory already given to the run's stack containers (stopped ones keep theirs: they can be started again). The run
    // container itself is not part of the budget (task 507).
    const mine = await this.daemon('GET', `/containers/json?all=1&filters=${label}`);
    let used = 0;
    for (const c of (mine.body as { Id: string }[] | null) ?? []) {
      const r = await this.daemon('GET', `/containers/${c.Id}/json`);
      used += Number((r.body as { HostConfig?: { Memory?: number } } | null)?.HostConfig?.Memory ?? 0);
    }
    const nets = await this.daemon('GET', `/networks?filters=${label}`);
    const ownNets = new Set<string>([run.network]);
    for (const n of (nets.body as { Id: string; Name: string }[] | null) ?? []) {
      ownNets.add(n.Id);
      ownNets.add(n.Name);
    }
    const vols = await this.daemon('GET', '/volumes');
    const existing = new Map<string, Record<string, string>>();
    for (const v of (vols.body as { Volumes?: { Name: string; Labels?: Record<string, string> | null }[] } | null)
      ?.Volumes ?? []) {
      existing.set(v.Name, v.Labels ?? {});
    }
    const rewritten = rewriteContainerCreate(body, run, {
      ownNetwork: (n) => ownNets.has(n) || [...ownNets].some((id) => id.startsWith(n) && n.length >= 12),
      ownVolume: (v) => !existing.has(v) || this.mine(existing.get(v)!),
      usedMemory: used,
    });
    // Named volumes that do not exist yet: created labelled first (the daemon would create them unlabelled).
    for (const name of new Set(rewritten.volumes)) {
      if (existing.has(name)) continue;
      const r = await this.daemon('POST', '/volumes/create', rewriteVolumeCreate({ Name: name }, run));
      if (r.status >= 300)
        throw new ProxyDenied(`volume ${name}: ${(r.body as { message?: string })?.message ?? r.status}`, r.status);
    }
    return this.forward(req, res, path, rewritten.body);
  }

  /** attach / exec start: checked like their plain requests, then the hijacked connection is spliced raw. */
  private async upgrade(req: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://docker');
    const version = /^\/v\d+\.\d+(?=\/)/.exec(url.pathname)?.[0] ?? '';
    const route = classify(req.method ?? 'GET', url.pathname.slice(version.length) || '/');
    if (route.kind === 'container' && route.action === 'attach') await this.ownContainer(route.id);
    else if (route.kind === 'exec') {
      const r = await this.daemon('GET', `/exec/${encodeURIComponent(route.id)}/json`);
      const containerId = (r.body as { ContainerID?: string } | null)?.ContainerID;
      if (r.status !== 200 || !containerId) throw new ProxyDenied(`No such exec instance: ${route.id}`, 404);
      await this.ownContainer(containerId);
    } else throw new ProxyDenied(`${req.method} ${url.pathname}: upgrade not allowed`);
    const upstream = connect(this.opts.daemonSocket);
    this.sockets.add(upstream);
    upstream.on('close', () => this.sockets.delete(upstream));
    await new Promise<void>((resolve, reject) => {
      upstream.once('connect', resolve);
      upstream.once('error', reject);
    });
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  }
}
