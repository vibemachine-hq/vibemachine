/**
 * Docker-in-run socket proxy (SPEC §12/§17.28, tasks 97/181): a unix socket, mounted into a run container as
 * `/var/run/docker.sock` when `docker_in_run.enabled`, that forwards a filtered Docker Engine API to the node's daemon.
 * The run sees and touches only objects labelled with its run (listings and events are scoped, everything else is
 * checked by inspecting it first — a foreign object is "not found"), creates are rewritten by `proxy-policy.ts`, and
 * networks it creates are joined by the run container so it reaches the stack by service name. At run end `cleanup()`
 * removes the run's containers, networks, volumes and images (those labelled `vibem.keep=true` stay; the master removes
 * them after `runtime.run_image_ttl_hours`), the unlabelled images its builds left (VM-3077) and the tags it put on
 * other images (VM-884). Streams (logs, events, build contexts) are piped; attach and
 * exec start (HTTP upgrade) are spliced raw after the ownership check and the daemon's 101.
 */
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { chmod, mkdir, rm, rmdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Duplex } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { BuildOutputReader, nodeBuildHolds, type BuildHolds } from './build-holds.js';
import {
  canonicalBody,
  classify,
  CONTAINER_CREATE,
  EXEC_CREATE,
  NETWORK_ATTACH,
  NETWORK_CREATE,
  VOLUME_CREATE,
  isOwned,
  KEEP_LABEL,
  normalizeImageRef,
  tagTarget,
  ownedLabelFilter,
  ProxyDenied,
  refuseFormBody,
  rewriteBuildQuery,
  rewriteContainerCreate,
  rewriteNetworkCreate,
  rewriteVolumeCreate,
  scopedFilters,
  type BodyShape,
  type ProxyRun,
} from './proxy-policy.js';

const BODY_MAX = 1024 * 1024;
const CREATE_SHAPES = { container: CONTAINER_CREATE, network: NETWORK_CREATE, volume: VOLUME_CREATE };

export interface RunDockerProxyOptions {
  /** The node's Docker daemon socket. */
  daemonSocket: string;
  /** Where the proxy listens (bind-mounted into the run container). */
  socketPath: string;
  run: ProxyRun;
  /** The run container's name: joined to networks the run creates. */
  runContainer: string;
  log?: (msg: string) => void;
  /** Unlabelled images of builds in runs (VM-3077; default: the node's). */
  holds?: BuildHolds;
}

/** What `cleanup()` removed (and kept). */
export interface RunDockerCleanup {
  containers: number;
  networks: number;
  volumes: number;
  /** Images labelled with the run. */
  images: number;
  /** Unlabelled images of its builds: earlier stages, steps of failed builds (VM-3077). */
  stages: number;
  /** Tags the run put on images it did not build, untagged. */
  tags: number;
  /** Images labelled `vibem.keep=true`, left for the TTL. */
  kept: number;
  errors: string[];
}

interface ImageInspect {
  Id: string;
  RepoTags?: string[] | null;
  RepoDigests?: string[] | null;
  Config?: { Labels?: Record<string, string> | null };
}

interface DaemonReply {
  status: number;
  body: unknown;
}

export class RunDockerProxy {
  private server: Server | undefined;
  private readonly sockets = new Set<Socket | Duplex>();
  /** Tags the run created (normalized refs, VM-884): the run may untag them, and they go at run end. */
  private readonly tags = new Set<string>();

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
    // Its own directory (VM-1661) goes too when empty; a shared one (an older layout) stays.
    await rmdir(dirname(this.opts.socketPath)).catch(() => undefined);
  }

  /** Tags the run created through the proxy (normalized). */
  get createdTags(): ReadonlySet<string> {
    return this.tags;
  }

  /** Tags the run created through the previous node process's proxy (VM-1661): untagged at run end too. */
  adoptTags(tags: Iterable<string>): void {
    for (const t of tags) this.tags.add(t);
  }

  private get holds(): BuildHolds {
    return this.opts.holds ?? nodeBuildHolds;
  }

  /** Unlabelled images the run's builds made or used (VM-3077), for {@link adoptBuilds}. */
  get buildImages(): { id: string; built: boolean }[] {
    return this.holds.of(this.opts.run.runId);
  }

  /** What {@link buildImages} was in the previous node process. */
  adoptBuilds(images: Iterable<{ id: string; built: boolean }>): void {
    for (const i of images) this.holds.hold(this.opts.run.runId, i.id, i.built);
  }

  /** Removes everything the run created through the proxy (run end). Never throws. */
  async cleanup(): Promise<RunDockerCleanup> {
    const label = encodeURIComponent(JSON.stringify({ label: ownedLabelFilter(this.opts.run.runId) }));
    const out: RunDockerCleanup = {
      containers: 0,
      networks: 0,
      volumes: 0,
      images: 0,
      stages: 0,
      tags: 0,
      kept: 0,
      errors: [],
    };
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
    // Tags on images the run did not build go first (untag only), then its own images, all their tags with them.
    for (const tag of [...this.tags]) {
      const info = await this.daemon('GET', `/images/${encodeURIComponent(tag)}/json`).catch(() => null);
      this.tags.delete(tag);
      if (info?.status !== 200 || this.mine(this.labelsOf(info.body))) continue;
      if (!this.untagOnly(info.body as ImageInspect, tag)) continue;
      if (await tryDo(`tag ${tag}`, () => this.daemon('DELETE', `/images/${encodeURIComponent(tag)}?noprune=1`))) {
        out.tags++;
      }
    }
    const images = await this.daemon('GET', `/images/json?filters=${label}`).catch(() => null);
    for (const i of (images?.body as { Id: string; Labels?: Record<string, string> | null }[] | undefined) ?? []) {
      if (i.Labels?.[KEEP_LABEL] === 'true') {
        out.kept++;
        continue;
      }
      if (
        await tryDo(`image ${i.Id.replace(/^sha256:/, '').slice(0, 12)}`, () =>
          this.daemon('DELETE', `/images/${i.Id}?force=1`),
        )
      ) {
        out.images++;
      }
    }
    // What its builds left without a label. No force: what a container or another image still needs stays.
    for (const id of this.holds.release(this.opts.run.runId)) {
      const info = await this.daemon('GET', `/images/${id}/json`).catch(() => null);
      if (info?.status !== 200) continue;
      const image = info.body as ImageInspect;
      const names = [...(image.RepoTags ?? []), ...(image.RepoDigests ?? [])].filter((r) => !r.startsWith('<none>'));
      if (names.length || Object.keys(this.labelsOf(image)).some((l) => l.startsWith('vibem.'))) continue;
      const r = await this.daemon('DELETE', `/images/${image.Id}?noprune=1`).catch(() => null);
      if (r && r.status < 300) out.stages++;
      else if (r?.status !== 404 && r?.status !== 409)
        out.errors.push(`build stage ${id}: ${r?.status ?? 'no answer'}`);
    }
    return out;
  }

  /** Whether removing `ref` from an image the run did not build only untags it (another tag names the image). */
  private untagOnly(info: ImageInspect, ref: string): boolean {
    const tags = (info.RepoTags ?? []).map(normalizeImageRef);
    return tags.includes(ref) && tags.length > 1;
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
      } else refuseFormBody(req.headers['content-type']);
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

  /**
   * `POST /build`: piped, reading the ids of the images it makes (VM-3077). A quiet build's answer has none, so the
   * daemon is asked for the full output and the client gets what a quiet build answers: the image id, or all of it when
   * the build failed.
   */
  private build(
    req: IncomingMessage,
    res: ServerResponse,
    path: (query: URLSearchParams) => string,
    query: URLSearchParams,
  ): Promise<void> {
    refuseFormBody(req.headers['content-type']);
    const quiet = /^(1|true|t|yes|on)$/i.test(query.get('q') ?? '');
    query.delete('q');
    const reader = new BuildOutputReader((id, built) => this.holds.hold(this.opts.run.runId, id, built));
    return new Promise((resolve, reject) => {
      const headers = { ...req.headers };
      delete headers.host;
      const options = { socketPath: this.opts.daemonSocket, method: 'POST', path: path(query), headers };
      const preq = request(options, (pres) => {
        const text = new StringDecoder('utf8');
        const kept: Buffer[] = [];
        res.writeHead(pres.statusCode ?? 500, pres.headers);
        res.flushHeaders();
        pres.on('data', (d: Buffer) => {
          reader.push(text.write(d));
          if (quiet) kept.push(d);
        });
        pres.on('error', reject);
        pres.on('end', () => {
          reader.end();
          if (quiet) {
            const ok = pres.statusCode === 200 && !reader.failed && reader.imageId;
            res.end(ok ? `${JSON.stringify({ stream: `${reader.imageId}\n` })}\r\n` : Buffer.concat(kept));
          }
          resolve();
        });
        if (!quiet) pres.pipe(res);
      });
      preq.on('error', reject);
      res.on('close', () => preq.destroy());
      req.pipe(preq);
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
        return this.build(req, res, (query) => target(path, query), rewriteBuildQuery(q, run));
      case 'image_tag':
        return this.tagImage(req, res, q, target());
      case 'image_remove':
        return this.removeImage(req, res, route.ref, q, version);
      case 'create': {
        const body = await this.readBody(req, CREATE_SHAPES[route.resource]);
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
          const body = await this.readBody(req, EXEC_CREATE);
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
          const body = await this.readBody(req, NETWORK_ATTACH);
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

  /**
   * `POST /images/{name}/tag` (VM-884): a tag that already names an image the run did not build (and did not tag) is
   * not moved; a new tag is recorded so the run may remove it again.
   */
  private async tagImage(req: IncomingMessage, res: ServerResponse, q: URLSearchParams, path: string): Promise<void> {
    const ref = tagTarget(q);
    if (!ref) throw new ProxyDenied('tag: repo is required', 400);
    const existing = await this.daemon('GET', `/images/${encodeURIComponent(ref)}/json`);
    if (existing.status === 200 && !this.mine(this.labelsOf(existing.body)) && !this.tags.has(ref)) {
      throw new ProxyDenied(`tag ${ref} names an image of the node; a run does not move it (use a tag of its own)`);
    }
    return this.forward(req, res, path, undefined, async (status) => {
      if (status < 300) this.tags.add(ref);
    });
  }

  /**
   * `DELETE /images/{name}` (VM-884): an image labelled with the run (by id or any tag), or a tag the run created on
   * another image — then untag only (no force, no prune) and only while another tag still names that image.
   */
  private async removeImage(
    req: IncomingMessage,
    res: ServerResponse,
    ref: string,
    q: URLSearchParams,
    version: string,
  ): Promise<void> {
    const r = await this.daemon('GET', `/images/${encodeURIComponent(ref)}/json`);
    if (r.status !== 200) throw new ProxyDenied(`No such image: ${ref}`, 404);
    const info = r.body as ImageInspect;
    const path = `${version}/images/${encodeURIComponent(ref)}`;
    if (this.mine(this.labelsOf(info))) {
      return this.forward(req, res, `${path}${q.size ? `?${q}` : ''}`, undefined, async (status) => {
        if (status < 300) for (const t of info.RepoTags ?? []) this.tags.delete(normalizeImageRef(t));
      });
    }
    const tag = normalizeImageRef(ref);
    if (!this.tags.has(tag)) {
      throw new ProxyDenied(
        `image ${ref} is shared by the node: a run removes only images it built and tags it created`,
      );
    }
    if (!this.untagOnly(info, tag)) {
      throw new ProxyDenied(`removing tag ${ref} would remove an image of the node (no other tag names it)`, 409);
    }
    return this.forward(req, res, `${path}?noprune=1`, undefined, async (status) => {
      if (status < 300) this.tags.delete(tag);
    });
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

  /**
   * attach / exec start: checked like their plain requests; the connection is spliced raw once the daemon took it over
   * (101). Any other answer is passed on and closes the connection.
   */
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
    if (req.headers['transfer-encoding']) throw new ProxyDenied('an upgrade request needs a Content-Length', 411);
    const length = Number(req.headers['content-length'] ?? 0);
    if (length > BODY_MAX) throw new ProxyDenied('request body too large', 413);
    client.on('error', () => client.destroy());
    if (head.length) client.unshift(head);
    const body = await readExactly(client, length);
    const headers = { ...req.headers };
    delete headers.host;
    const { answer, upstream, first } = await new Promise<{
      answer: IncomingMessage;
      upstream?: Duplex;
      first?: Buffer;
    }>((resolve, reject) => {
      const preq = request({
        socketPath: this.opts.daemonSocket,
        method: req.method,
        path: req.url,
        headers,
        agent: false,
      });
      preq.on('upgrade', (res, socket, rest) => resolve({ answer: res, upstream: socket, first: rest }));
      preq.on('response', (res) => resolve({ answer: res }));
      preq.on('error', reject);
      client.once('close', () => preq.destroy());
      preq.end(body);
    });
    const lines = [`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}`];
    for (let i = 0; i < answer.rawHeaders.length; i += 2) {
      const name = answer.rawHeaders[i]!;
      if (!upstream && /^(connection|keep-alive|transfer-encoding)$/i.test(name)) continue;
      lines.push(`${name}: ${answer.rawHeaders[i + 1]}`);
    }
    if (!upstream) {
      // Not taken over: this answer ends the connection, whatever else the client sends is dropped.
      client.write(`${[...lines, 'Connection: close'].join('\r\n')}\r\n\r\n`);
      answer.on('error', () => client.destroy());
      answer.pipe(client);
      client.resume();
      return;
    }
    this.sockets.add(upstream);
    upstream.on('close', () => this.sockets.delete(upstream));
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
    client.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (first?.length) client.write(first);
    upstream.pipe(client);
    client.pipe(upstream);
  }
}

/** The next `length` bytes of a paused stream; what follows them stays unread. */
async function readExactly(stream: Duplex, length: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let left = length;
  while (left > 0) {
    const chunk = stream.read() as Buffer | null;
    if (chunk) {
      chunks.push(chunk.subarray(0, left));
      if (chunk.length > left) stream.unshift(chunk.subarray(left));
      left -= Math.min(left, chunk.length);
      continue;
    }
    if (stream.readableEnded || stream.destroyed) throw new ProxyDenied('request body ended early', 400);
    await new Promise<void>((resolve) => {
      const done = () => {
        for (const e of ['readable', 'end', 'close']) stream.off(e, done);
        resolve();
      };
      for (const e of ['readable', 'end', 'close']) stream.on(e, done);
    });
  }
  return Buffer.concat(chunks);
}
