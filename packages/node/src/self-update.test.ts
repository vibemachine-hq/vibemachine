// Node self-update (task VM-439): the recreate body, the node side with a fake engine, and the helper script itself
// run with `node -e` against a fake Docker API on a unix socket (swap and rollback).
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { recreateBody, SelfUpdater, splitRef, UPDATE_HELPER_SCRIPT, type SelfInspect } from './self-update.js';

const ID = 'aaaabbbbcccc1111222233334444555566667777888899990000aaaabbbbcccc';

const self: SelfInspect = {
  Id: ID,
  Name: '/vibem-node',
  Image: 'sha256:old',
  Config: {
    Image: 'vibemachine:dev',
    Hostname: 'aaaabbbbcccc',
    User: '995:995',
    Env: ['PATH=/usr/local/bin:/usr/bin', 'NODE_ENV=production', 'VIBEM_ROLE=node', 'VIBEM_MASTER_URL=https://m:3100'],
    Cmd: null,
    Entrypoint: ['/usr/bin/tini', '--', 'vibem-entrypoint'],
    WorkingDir: '/app',
    Labels: { 'org.opencontainers.image.title': 'vibemachine', 'com.example.owner': 'me' },
    StopTimeout: 40,
  },
  HostConfig: {
    Binds: ['vibem-node-data:/data:nocopy', '/var/run/docker.sock:/var/run/docker.sock'],
    RestartPolicy: { Name: 'unless-stopped' },
    Memory: 268435456,
    GroupAdd: ['988'],
  },
  NetworkSettings: { Networks: { bridge: { Aliases: null } } },
  Mounts: [
    { Type: 'volume', Destination: '/data' },
    { Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' },
  ],
};
const oldImage = {
  Id: 'sha256:old',
  Config: {
    Env: ['PATH=/usr/local/bin:/usr/bin', 'NODE_ENV=production'],
    Cmd: null,
    Entrypoint: ['/usr/bin/tini', '--', 'vibem-entrypoint'],
    WorkingDir: '/app',
    User: '',
    Labels: { 'org.opencontainers.image.title': 'vibemachine' },
  },
};

describe('recreateBody (VM-439)', () => {
  it("keeps the owner's settings, drops what the old image set and Docker's default hostname", () => {
    expect(recreateBody(self, oldImage, 'reg/vibemachine:0.4.1-arm64')).toEqual({
      Image: 'reg/vibemachine:0.4.1-arm64',
      Env: ['VIBEM_ROLE=node', 'VIBEM_MASTER_URL=https://m:3100'],
      Labels: { 'com.example.owner': 'me' },
      User: '995:995',
      StopTimeout: 40,
      HostConfig: self.HostConfig,
      NetworkingConfig: { EndpointsConfig: { bridge: {} } },
    });
    // Docker's default runtime stays implicit (a run's Docker proxy refused an explicit runc in the real check).
    expect(
      recreateBody({ ...self, HostConfig: { ...self.HostConfig, Runtime: 'runc' } }, oldImage, 'x').HostConfig,
    ).toEqual(self.HostConfig);
    expect(recreateBody({ ...self, HostConfig: { Runtime: 'nvidia' } }, oldImage, 'x').HostConfig).toEqual({
      Runtime: 'nvidia',
    });
    // An own hostname, command and network alias stay.
    const custom = recreateBody(
      {
        ...self,
        Config: { ...self.Config, Hostname: 'pi-node', Cmd: ['run'] },
        NetworkSettings: { Networks: { 'vibem-net': { Aliases: ['aaaabbbbcccc', 'node'] } } },
      },
      oldImage,
      'x',
    );
    expect(custom).toMatchObject({
      Hostname: 'pi-node',
      Cmd: ['run'],
      NetworkingConfig: { EndpointsConfig: { 'vibem-net': { Aliases: ['node'] } } },
    });
  });
});

type Call = { method: string; path: string; body?: Record<string, unknown> };

function fakeDocker(over: { pull?: () => Promise<void>; newId?: string } = {}) {
  const calls: Call[] = [];
  const pulls: { ref: string; auth?: string }[] = [];
  return {
    calls,
    pulls,
    json: <T>(method: string, path: string, body?: unknown): Promise<T> => {
      calls.push({ method, path, ...(body ? { body: body as Record<string, unknown> } : {}) });
      if (path.startsWith('/containers/') && path.endsWith('/json')) return Promise.resolve(self as T);
      if (path === '/images/sha256%3Aold/json') return Promise.resolve(oldImage as T);
      if (path.startsWith('/images/')) return Promise.resolve({ Id: over.newId ?? 'sha256:new' } as T);
      if (path.startsWith('/containers/create')) return Promise.resolve({ Id: 'HELPER' } as T);
      return Promise.resolve({} as T);
    },
    imagePull: (ref: string, auth?: string) => {
      pulls.push({ ref, ...(auth ? { auth } : {}) });
      return over.pull?.() ?? Promise.resolve();
    },
  };
}

describe('SelfUpdater (VM-439)', () => {
  const input = {
    image: 'reg.example/vibemachine/vibemachine:0.4.1-arm64',
    registry: 'reg.example',
    username: 'pull',
    password: 's3cret',
  };

  it('pulls with the read-only credentials and starts the helper of the new image with the swap plan', async () => {
    const docker = fakeDocker();
    const u = new SelfUpdater({ selfContainer: 'aaaabbbbcccc', docker, delayMs: 5, settleMs: 7 });
    expect(await u.start(input)).toEqual({
      container: 'vibem-node',
      from_image: 'vibemachine:dev',
      to_image: input.image,
      helper: 'vibem-node-update-aaaabbbbcccc',
    });
    expect(docker.pulls).toHaveLength(1);
    expect(JSON.parse(Buffer.from(docker.pulls[0]!.auth!, 'base64url').toString())).toEqual({
      username: 'pull',
      password: 's3cret',
      serveraddress: 'reg.example',
    });
    const create = docker.calls.find((c) => c.path === '/containers/create?name=vibem-node-update-aaaabbbbcccc')!;
    expect(create.body).toMatchObject({
      Image: input.image,
      Entrypoint: ['node', '-e', UPDATE_HELPER_SCRIPT],
      User: '0:0',
      HostConfig: {
        AutoRemove: true,
        Binds: ['/var/run/docker.sock:/var/run/docker.sock'],
        NetworkMode: 'none',
        CapDrop: ['ALL'],
        Memory: 64 * 1024 * 1024,
      },
    });
    const env = create.body!.Env as string[];
    expect(env).toContain(`VIBEM_SELF=${ID}`);
    expect(env).toContain('VIBEM_NAME=vibem-node');
    expect(env).toContain('VIBEM_DELAY_MS=5');
    const plan = JSON.parse(env.find((e) => e.startsWith('VIBEM_CREATE='))!.slice('VIBEM_CREATE='.length)) as {
      Image: string;
    };
    expect(plan.Image).toBe(input.image);
    expect(docker.calls.at(-1)).toEqual({ method: 'POST', path: '/containers/HELPER/start' });
    // Never the password in what goes into the helper.
    expect(JSON.stringify(create.body)).not.toContain('s3cret');
  });

  it('refuses a native install, a container without the socket, the same image; a failed pull hides the password', async () => {
    await expect(new SelfUpdater({ selfContainer: null, docker: fakeDocker() }).start(input)).rejects.toMatchObject({
      code: 'unsupported',
    });
    const noSock = fakeDocker();
    noSock.json = (<T>(method: string, path: string) =>
      Promise.resolve((path.endsWith('/json') ? { ...self, Mounts: [] } : {}) as T)) as typeof noSock.json;
    await expect(new SelfUpdater({ selfContainer: 'x', docker: noSock }).start(input)).rejects.toMatchObject({
      code: 'no_socket',
    });
    await expect(
      new SelfUpdater({ selfContainer: 'x', docker: fakeDocker({ newId: 'sha256:old' }) }).start(input),
    ).rejects.toMatchObject({ code: 'up_to_date' });
    const bad = fakeDocker({ pull: () => Promise.reject(new Error('pull: unauthorized for pull:s3cret')) });
    await expect(new SelfUpdater({ selfContainer: 'x', docker: bad }).start(input)).rejects.toMatchObject({
      code: 'pull_failed',
      message: 'pull: unauthorized for pull:***',
    });
  });
});

describe('SelfUpdater run image (VM-448)', () => {
  const input = {
    image: 'reg.example/vibemachine/vibemachine:0.4.1-amd64',
    registry: 'reg.example',
    username: 'pull',
    password: 's3cret',
    run_image: 'reg.example/vibemachine/vibemachine-run:prod-bbbb-amd64',
    run_image_local: 'vibemachine-run:prod-bbbb',
  };

  it('pulls the run image too and tags it under the master run image name, also when the node image is current', async () => {
    const docker = fakeDocker();
    await new SelfUpdater({ selfContainer: 'aaaabbbbcccc', docker }).start(input);
    expect(docker.pulls.map((p) => p.ref)).toEqual([input.image, input.run_image]);
    expect(docker.calls).toContainEqual(
      expect.objectContaining({
        method: 'POST',
        path: `/images/${encodeURIComponent(input.run_image)}/tag?repo=vibemachine-run&tag=prod-bbbb`,
      }),
    );
    const current = fakeDocker({ newId: 'sha256:old' });
    await expect(new SelfUpdater({ selfContainer: 'x', docker: current }).start(input)).rejects.toMatchObject({
      code: 'up_to_date',
    });
    expect(current.pulls.map((p) => p.ref)).toEqual([input.image, input.run_image]);
  });

  it('splits image references', () => {
    expect(splitRef('reg.example:5000/ns/vibemachine-run:prod-b')).toEqual({
      repo: 'reg.example:5000/ns/vibemachine-run',
      tag: 'prod-b',
    });
    expect(splitRef('reg.example:5000/ns/img')).toEqual({ repo: 'reg.example:5000/ns/img', tag: 'latest' });
  });
});

/** A fake Docker API on a unix socket for the helper script: records calls, answers per the scenario. */
function dockerServer(newState: { Running: boolean; RestartCount?: number }) {
  const dir = mkdtempSync(join(tmpdir(), 'vibem-upd-'));
  const sock = join(dir, 'docker.sock');
  const calls: string[] = [];
  let created: unknown;
  const server: Server = createServer((req, res) => {
    let text = '';
    req.on('data', (c: Buffer) => (text += c.toString()));
    req.on('end', () => {
      calls.push(`${req.method} ${req.url}`);
      if (req.method === 'POST' && req.url?.startsWith('/containers/create')) {
        created = JSON.parse(text);
        res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ Id: 'NEW' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/containers/NEW/json') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            State: {
              Running: newState.Running,
              Restarting: false,
              Status: newState.Running ? 'running' : 'exited',
              ExitCode: newState.Running ? 0 : 1,
            },
            RestartCount: newState.RestartCount ?? 0,
          }),
        );
        return;
      }
      res.writeHead(req.method === 'DELETE' ? 204 : 204).end();
    });
  });
  return {
    sock,
    calls,
    created: () => created,
    listen: () => new Promise<void>((r) => server.listen(sock, r)),
    close: () => {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function runHelper(sock: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', UPDATE_HELPER_SCRIPT], {
      env: {
        VIBEM_DOCKER_SOCK: sock,
        VIBEM_SELF: 'OLD',
        VIBEM_NAME: 'vibem-node',
        VIBEM_CREATE: JSON.stringify({ Image: 'new:1', HostConfig: {} }),
        VIBEM_DELAY_MS: '1',
        VIBEM_SETTLE_MS: '1',
      },
    });
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    child.stderr.on('data', (c: Buffer) => (out += c.toString()));
    child.on('close', (code) => resolve({ code, out }));
  });
}

describe('the update helper script (VM-439)', () => {
  let srv: ReturnType<typeof dockerServer> | undefined;
  afterEach(() => srv?.close());

  it('swaps: rename aside, stop, create on the new image, start, check, remove the old one', async () => {
    srv = dockerServer({ Running: true });
    await srv.listen();
    const { code, out } = await runHelper(srv.sock);
    expect(code, out).toBe(0);
    expect(srv.calls).toEqual([
      'DELETE /containers/vibem-node-old?force=1',
      'POST /containers/OLD/rename?name=vibem-node-old',
      'POST /containers/OLD/stop?t=40',
      'POST /containers/create?name=vibem-node',
      'POST /containers/NEW/start',
      'GET /containers/NEW/json',
      'DELETE /containers/OLD?force=1',
    ]);
    expect(srv.created()).toEqual({ Image: 'new:1', HostConfig: {} });
    expect(out).toMatch(/updated: vibem-node runs new:1/);
  });

  it('rolls back when the new container does not stay up: it goes, the old one gets its name back and starts', async () => {
    srv = dockerServer({ Running: false });
    await srv.listen();
    const { code, out } = await runHelper(srv.sock);
    expect(code).toBe(1);
    expect(srv.calls.slice(-4)).toEqual([
      'GET /containers/NEW/json',
      'DELETE /containers/NEW?force=1',
      'POST /containers/OLD/rename?name=vibem-node',
      'POST /containers/OLD/start',
    ]);
    expect(out).toMatch(/update failed: the new container did not stay up \(exited, exit 1\); rolling back/);
  });
});
