/**
 * Node self-update (task VM-439, part B of VM-199; protocol 33 `node.self_update`). A containerised node pulls the
 * target image, then starts a short-lived helper container of the NEW image (Docker socket only, no network, no
 * capabilities, 64 MB, auto-removed) and answers the master. The helper, outside the node container, swaps it:
 *
 *   rename the node container aside (`<name>-old`) → stop it → create `<name>` on the new image with the same settings
 *   → start it → after a settle time it must still run without restarts → remove the old one.
 *
 * Any failure removes the new container and renames and starts the old one again (rollback). The new container keeps
 * everything the owner gave the old one — env, labels, command, user, mounts and volumes (the node token in
 * `vibem-node-data` carries over), restart policy, limits, networks — minus what came from the old image, so the new
 * image's own defaults (PATH, NODE_ENV, entrypoint) apply. A native install has nothing to swap: `unsupported`.
 */
import type { NodeSelfUpdateMessage, NodeSelfUpdateResult } from '@vibem/shared';
import { VIBEM_LABELS } from '@vibem/shared';
import { registryAuthHeader } from './docker/deploy-proxy.js';

export interface SelfUpdateDocker {
  json<T>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T>;
  imagePull(ref: string, auth?: string): Promise<void>;
}

export interface SelfUpdateOptions {
  /** Its own container (hostname inside Docker), null for a native install. */
  selfContainer: string | null;
  docker: SelfUpdateDocker;
  /** Where the Docker socket is inside the node container. */
  dockerSocket?: string;
  log?: (msg: string) => void;
  /** Helper timing (tests): delay before the swap (the answer reaches the master first) and the settle time. */
  delayMs?: number;
  settleMs?: number;
}

/** A command error with a code the node agent forwards (`command.result.error.code`). */
export class SelfUpdateError extends Error {
  constructor(
    readonly code: 'unsupported' | 'no_socket' | 'up_to_date' | 'pull_failed' | 'failed',
    message: string,
  ) {
    super(message);
  }
}

interface ContainerConfig {
  /** The image reference the container was created from (`vibemachine:dev`). */
  Image?: string;
  Hostname?: string;
  User?: string;
  Env?: string[] | null;
  Cmd?: string[] | null;
  Entrypoint?: string[] | null;
  WorkingDir?: string;
  Labels?: Record<string, string> | null;
  Tty?: boolean;
  OpenStdin?: boolean;
  StopSignal?: string;
  StopTimeout?: number;
}

export interface SelfInspect {
  Id: string;
  Name?: string;
  Image?: string;
  Config?: ContainerConfig;
  HostConfig?: Record<string, unknown>;
  NetworkSettings?: { Networks?: Record<string, { Aliases?: string[] | null; IPAMConfig?: unknown } | null> | null };
  Mounts?: { Type?: string; Source?: string; Destination?: string }[];
}

interface ImageInspect {
  Id?: string;
  Config?: ContainerConfig | null;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The create body of the node container on `image` (pure): the old container's settings without what its old image
 * set, so the new image's defaults apply. The hostname is dropped when it is Docker's default (the container id).
 */
export function recreateBody(self: SelfInspect, oldImage: ImageInspect, image: string): Record<string, unknown> {
  const c = self.Config ?? {};
  const base = oldImage.Config ?? {};
  const baseEnv = new Set(base.Env ?? []);
  const baseLabels = base.Labels ?? {};
  const labels = Object.fromEntries(Object.entries(c.Labels ?? {}).filter(([k, v]) => baseLabels[k] !== v));
  const hostname = c.Hostname && !self.Id.startsWith(c.Hostname) ? c.Hostname : undefined;
  const networks = Object.entries(self.NetworkSettings?.Networks ?? {}).map(([name, n]) => [
    name,
    {
      // Docker adds the short id as an alias; the new container gets its own.
      ...(n?.Aliases?.filter((a) => !self.Id.startsWith(a)).length
        ? { Aliases: n.Aliases.filter((a) => !self.Id.startsWith(a)) }
        : {}),
      ...(n?.IPAMConfig ? { IPAMConfig: n.IPAMConfig } : {}),
    },
  ]);
  return {
    Image: image,
    Env: (c.Env ?? []).filter((e) => !baseEnv.has(e)),
    Labels: labels,
    ...(!same(c.Cmd, base.Cmd) ? { Cmd: c.Cmd } : {}),
    ...(!same(c.Entrypoint, base.Entrypoint) ? { Entrypoint: c.Entrypoint } : {}),
    ...(c.User !== undefined && c.User !== (base.User ?? '') ? { User: c.User } : {}),
    ...(c.WorkingDir !== undefined && c.WorkingDir !== (base.WorkingDir ?? '') ? { WorkingDir: c.WorkingDir } : {}),
    ...(hostname ? { Hostname: hostname } : {}),
    ...(c.Tty ? { Tty: true } : {}),
    ...(c.OpenStdin ? { OpenStdin: true } : {}),
    ...(c.StopSignal && c.StopSignal !== base.StopSignal ? { StopSignal: c.StopSignal } : {}),
    ...(c.StopTimeout !== undefined ? { StopTimeout: c.StopTimeout } : {}),
    // Docker's default runtime stays implicit (an explicit `runc` is refused by restricted daemons/proxies).
    HostConfig: withoutDefaultRuntime(self.HostConfig ?? {}),
    ...(networks.length ? { NetworkingConfig: { EndpointsConfig: Object.fromEntries(networks) } } : {}),
  };
}

function withoutDefaultRuntime(host: Record<string, unknown>): Record<string, unknown> {
  if (host.Runtime !== 'runc') return host;
  const { Runtime: _runtime, ...rest } = host;
  return rest;
}

/**
 * The helper's script (CommonJS for `node -e`): the swap and its rollback over the Docker socket. Env: VIBEM_SELF (old
 * container id), VIBEM_NAME, VIBEM_CREATE (create body JSON), VIBEM_DELAY_MS, VIBEM_SETTLE_MS, VIBEM_DOCKER_SOCK.
 * Exits 0 after a swap, 1 after a rollback (its log says why).
 */
export const UPDATE_HELPER_SCRIPT = String.raw`
const http = require('node:http');
const sock = process.env.VIBEM_DOCKER_SOCK || '/var/run/docker.sock';
const call = (method, path, body) => new Promise((done) => {
  const data = body === undefined ? undefined : JSON.stringify(body);
  const headers = data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {};
  const req = http.request({ socketPath: sock, method, path, headers }, (res) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (c) => (text += c));
    res.on('end', () => {
      let json = null;
      try { json = JSON.parse(text); } catch {}
      done({ status: res.statusCode, body: json, text: text.trim() });
    });
  });
  req.on('error', (e) => done({ status: 0, body: null, text: String(e) }));
  if (data) req.write(data);
  req.end();
});
const ok = (r) => r.status >= 200 && r.status < 300;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (m) => console.log(new Date().toISOString() + ' ' + m);
(async () => {
  const self = encodeURIComponent(process.env.VIBEM_SELF);
  const name = process.env.VIBEM_NAME;
  const aside = name + '-old';
  const body = JSON.parse(process.env.VIBEM_CREATE);
  await sleep(Number(process.env.VIBEM_DELAY_MS || 2000));
  await call('DELETE', '/containers/' + encodeURIComponent(aside) + '?force=1');
  let r = await call('POST', '/containers/' + self + '/rename?name=' + encodeURIComponent(aside));
  if (!ok(r)) { log('update failed: rename: ' + r.text); process.exit(1); }
  let created = null;
  const rollback = async (why) => {
    log('update failed: ' + why + '; rolling back');
    if (created) await call('DELETE', '/containers/' + created + '?force=1');
    await call('POST', '/containers/' + self + '/rename?name=' + encodeURIComponent(name));
    await call('POST', '/containers/' + self + '/start');
    process.exit(1);
  };
  r = await call('POST', '/containers/' + self + '/stop?t=40');
  if (!ok(r) && r.status !== 304) return rollback('stop: ' + r.text);
  r = await call('POST', '/containers/create?name=' + encodeURIComponent(name), body);
  if (!ok(r) || !r.body || !r.body.Id) return rollback('create: ' + r.text);
  created = r.body.Id;
  r = await call('POST', '/containers/' + created + '/start');
  if (!ok(r) && r.status !== 304) return rollback('start: ' + r.text);
  await sleep(Number(process.env.VIBEM_SETTLE_MS || 20000));
  r = await call('GET', '/containers/' + created + '/json');
  const st = r.body && r.body.State;
  if (!st || !st.Running || st.Restarting || (r.body.RestartCount || 0) > 0) {
    return rollback('the new container did not stay up (' + (st ? st.Status + ', exit ' + st.ExitCode : 'gone') + ')');
  }
  await call('DELETE', '/containers/' + self + '?force=1');
  log('updated: ' + name + ' runs ' + body.Image);
})();
`;

/** `reg:5000/ns/name:tag` → repo `reg:5000/ns/name`, tag `tag` (no tag = `latest`; a digest stays in the repo). */
export function splitRef(ref: string): { repo: string; tag: string } {
  const slash = ref.lastIndexOf('/');
  const colon = ref.lastIndexOf(':');
  if (colon > slash && !ref.includes('@')) return { repo: ref.slice(0, colon), tag: ref.slice(colon + 1) };
  return { repo: ref, tag: 'latest' };
}

export class SelfUpdater {
  private readonly socket: string;
  private running = false;

  constructor(private readonly opts: SelfUpdateOptions) {
    this.socket = opts.dockerSocket ?? '/var/run/docker.sock';
  }

  /** Pulls the image and starts the helper; resolves before the swap (the helper waits `delayMs`). */
  async start(input: Omit<NodeSelfUpdateMessage, 'type' | 'request_id'>): Promise<NodeSelfUpdateResult> {
    if (!this.opts.selfContainer) {
      throw new SelfUpdateError('unsupported', 'not in a container: a native install is updated by hand');
    }
    if (this.running) throw new SelfUpdateError('failed', 'an update is already starting');
    this.running = true;
    try {
      return await this.prepare(input);
    } finally {
      this.running = false;
    }
  }

  private async prepare(input: Omit<NodeSelfUpdateMessage, 'type' | 'request_id'>): Promise<NodeSelfUpdateResult> {
    const docker = this.opts.docker;
    const self = await docker.json<SelfInspect>(
      'GET',
      `/containers/${encodeURIComponent(this.opts.selfContainer!)}/json`,
    );
    const name = (self.Name ?? '').replace(/^\//, '');
    const socketSource =
      (self.Mounts ?? []).find((m) => m.Type === 'bind' && m.Destination === this.socket)?.Source ?? null;
    if (!socketSource || !name) {
      throw new SelfUpdateError('no_socket', 'the node container has no Docker socket mount to update itself with');
    }
    const auth =
      input.registry && input.username && input.password
        ? registryAuthHeader({ registry: input.registry, username: input.username, password: input.password })
        : undefined;
    this.opts.log?.(`self-update: pulling ${input.image}`);
    try {
      await docker.imagePull(input.image, auth);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new SelfUpdateError('pull_failed', input.password ? msg.split(input.password).join('***') : msg);
    }
    // The master's run image (task VM-448): pulled and tagged under the name `run.start.master_image` uses, before
    // the node image check, so a node whose image is current still gets the run image.
    if (input.run_image) {
      this.opts.log?.(`self-update: pulling the run image ${input.run_image}`);
      try {
        await docker.imagePull(input.run_image, auth);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new SelfUpdateError('pull_failed', input.password ? msg.split(input.password).join('***') : msg);
      }
      if (input.run_image_local && input.run_image_local !== input.run_image) {
        const { repo, tag } = splitRef(input.run_image_local);
        await docker.json(
          'POST',
          `/images/${encodeURIComponent(input.run_image)}/tag?repo=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}`,
        );
      }
    }
    const next = await docker.json<ImageInspect>('GET', `/images/${encodeURIComponent(input.image)}/json`);
    if (next.Id && next.Id === self.Image) {
      throw new SelfUpdateError('up_to_date', `the node already runs ${input.image}`);
    }
    const old = self.Image
      ? await docker.json<ImageInspect>('GET', `/images/${encodeURIComponent(self.Image)}/json`).catch(() => ({}))
      : {};
    const body = recreateBody(self, old, input.image);
    const helper = `vibem-node-update-${self.Id.slice(0, 12).toLowerCase()}`;
    await docker.json('DELETE', `/containers/${helper}?force=1`).catch(() => undefined);
    const created = await docker.json<{ Id: string }>('POST', `/containers/create?name=${helper}`, {
      Image: input.image,
      Entrypoint: ['node', '-e', UPDATE_HELPER_SCRIPT],
      Cmd: [],
      User: '0:0',
      Env: [
        `VIBEM_SELF=${self.Id}`,
        `VIBEM_NAME=${name}`,
        `VIBEM_CREATE=${JSON.stringify(body)}`,
        `VIBEM_DELAY_MS=${this.opts.delayMs ?? 2000}`,
        `VIBEM_SETTLE_MS=${this.opts.settleMs ?? 20_000}`,
      ],
      Labels: {
        [VIBEM_LABELS.managed]: 'true',
        [VIBEM_LABELS.kind]: 'node-update',
        [VIBEM_LABELS.createdBy]: 'system',
      },
      HostConfig: {
        AutoRemove: true,
        Binds: [`${socketSource}:/var/run/docker.sock`],
        NetworkMode: 'none',
        Memory: 64 * 1024 * 1024,
        MemorySwap: 64 * 1024 * 1024,
        PidsLimit: 32,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        RestartPolicy: { Name: 'no' },
      },
    });
    await docker.json('POST', `/containers/${created.Id}/start`);
    this.opts.log?.(`self-update: helper ${helper} swaps ${name} to ${input.image}`);
    return { container: name, from_image: self.Config?.Image ?? self.Image ?? '', to_image: input.image, helper };
  }
}
