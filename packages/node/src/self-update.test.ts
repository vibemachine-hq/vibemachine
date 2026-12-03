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

  it('a registry that requires a login gets it for both pulls, whatever the token length (VM-532)', async () => {
    // The daemon decodes X-Registry-Auth with Go's padded base64.URLEncoding and pulls anonymously when it cannot:
    // the built-in registry then answers "no basic auth credentials".
    const daemonAuth = (header?: string): { username?: string; password?: string } | null => {
      if (!header || header.length % 4 !== 0 || !/^[A-Za-z0-9_-]*={0,2}$/.test(header)) return null;
      return JSON.parse(Buffer.from(header.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()) as {
        username?: string;
      };
    };
    for (const password of ['t', 'to', 'tok', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJqb2luIn0.sig-_x']) {
      const pulls: string[] = [];
      const docker = fakeDocker();
      docker.imagePull = (ref: string, auth?: string) => {
        const login = daemonAuth(auth);
        if (login?.username !== 'vibem' || login.password !== password) {
          return Promise.reject(new Error(`Head "https://10.0.1.5:3200/v2/${ref}": no basic auth credentials`));
        }
        pulls.push(ref);
        return Promise.resolve();
      };
      await new SelfUpdater({ selfContainer: 'aaaabbbbcccc', docker }).start({
        ...input,
        registry: '10.0.1.5:3200',
        username: 'vibem',
        password,
      });
      expect(pulls).toEqual([input.image, input.run_image]);
    }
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
function dockerServer(newState: { Running: boolean; RestartCount?: number }, oldRunning = true) {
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
      if (req.method === 'GET' && req.url === '/containers/vibem-node/json') {
        // The restored old container (rollback mode, VM-465).
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            State: { Running: oldRunning, Restarting: false, Status: oldRunning ? 'running' : 'exited' },
            RestartCount: 0,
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

function runHelper(sock: string, extra: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', UPDATE_HELPER_SCRIPT], {
      env: {
        VIBEM_DOCKER_SOCK: sock,
        VIBEM_SELF: 'OLD',
        VIBEM_NAME: 'vibem-node',
        VIBEM_CREATE: JSON.stringify({ Image: 'new:1', HostConfig: {} }),
        VIBEM_DELAY_MS: '1',
        VIBEM_SETTLE_MS: '1',
        ...extra,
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

describe('the update helper script: keep and restore the old container (VM-465)', () => {
  let srv: ReturnType<typeof dockerServer> | undefined;
  afterEach(() => srv?.close());

  it('keeps the old container (stopped, renamed) after the swap with VIBEM_KEEP_OLD=1', async () => {
    srv = dockerServer({ Running: true });
    await srv.listen();
    const { code, out } = await runHelper(srv.sock, { VIBEM_KEEP_OLD: '1' });
    expect(code, out).toBe(0);
    expect(srv.calls.at(-1)).toBe('GET /containers/NEW/json');
    expect(srv.calls).not.toContain('DELETE /containers/OLD?force=1');
    expect(out).toMatch(/vibem-node-old is kept until the update is confirmed/);
  });

  it('restores: the new container steps aside, the old one gets its name back, starts and stays up', async () => {
    srv = dockerServer({ Running: true }, true);
    await srv.listen();
    const { code, out } = await runHelper(srv.sock, { VIBEM_MODE: 'rollback', VIBEM_SELF: 'NEW' });
    expect(code, out).toBe(0);
    expect(srv.calls).toEqual([
      'DELETE /containers/vibem-node-failed?force=1',
      'POST /containers/NEW/rename?name=vibem-node-failed',
      'POST /containers/NEW/stop?t=40',
      'POST /containers/vibem-node-old/rename?name=vibem-node',
      'POST /containers/vibem-node/start',
      'GET /containers/vibem-node/json',
      'DELETE /containers/NEW?force=1',
    ]);
    expect(out).toMatch(/restored: vibem-node runs its old container again/);
  });

  it('keeps the new container when the old one does not stay up', async () => {
    srv = dockerServer({ Running: true }, false);
    await srv.listen();
    const { code, out } = await runHelper(srv.sock, { VIBEM_MODE: 'rollback', VIBEM_SELF: 'NEW' });
    expect(code).toBe(1);
    expect(srv.calls.slice(-4)).toEqual([
      'POST /containers/vibem-node/stop?t=10',
      'POST /containers/vibem-node/rename?name=vibem-node-old',
      'POST /containers/NEW/rename?name=vibem-node',
      'POST /containers/NEW/start',
    ]);
    expect(out).toMatch(/restore failed: the old container did not stay up/);
  });
});

describe('SelfUpdater.finish (VM-465)', () => {
  const withOld = (hasOld: boolean) => {
    const d = fakeDocker();
    const json = d.json;
    d.json = (<T>(method: string, path: string, body?: unknown): Promise<T> => {
      if (path === '/containers/vibem-node-old/json') {
        d.calls.push({ method, path });
        return hasOld ? Promise.resolve({ Id: 'OLDID' } as T) : Promise.reject(new Error('404 no such container'));
      }
      return json<T>(method, path, body);
    }) as typeof d.json;
    return d;
  };

  it('confirm removes the kept old container; restore starts a helper of the current image; nothing without one', async () => {
    const ok = withOld(true);
    expect(await new SelfUpdater({ selfContainer: 'x', docker: ok }).finish(true)).toMatchObject({
      action: 'removed_old',
    });
    expect(ok.calls).toContainEqual({ method: 'DELETE', path: '/containers/vibem-node-old?force=1' });
    const bad = withOld(true);
    expect(
      await new SelfUpdater({ selfContainer: 'aaaabbbbcccc', docker: bad, delayMs: 3 }).finish(false),
    ).toMatchObject({
      action: 'restoring',
    });
    const create = bad.calls.find((c) => c.path.startsWith('/containers/create?name=vibem-node-restore-'))!;
    expect(create.body).toMatchObject({ Image: 'vibemachine:dev', HostConfig: { NetworkMode: 'none' } });
    expect(create.body!.Env).toEqual(expect.arrayContaining(['VIBEM_MODE=rollback', 'VIBEM_NAME=vibem-node']));
    expect(await new SelfUpdater({ selfContainer: 'x', docker: withOld(false) }).finish(true)).toMatchObject({
      action: 'nothing',
    });
    expect(await new SelfUpdater({ selfContainer: null, docker: withOld(true) }).finish(true)).toMatchObject({
      action: 'nothing',
    });
  });

  it("restore sends the failed container's last log lines, token shapes redacted; a log that cannot be read is no failure (VM-468)", async () => {
    const d = withOld(true);
    const asked: { id: string; tail?: number }[] = [];
    const lines = Array.from({ length: 45 }, (_, i) => `line ${i}`);
    const withLogs = Object.assign(d, {
      logs: (id: string, opts: { tail?: number }) => {
        asked.push({ id, ...(opts.tail ? { tail: opts.tail } : {}) });
        return Promise.resolve(`${lines.join('\n')}\r\nsecret ghp_${'a'.repeat(36)}\n\n`);
      },
    });
    const r = await new SelfUpdater({ selfContainer: 'aaaabbbbcccc', docker: withLogs, delayMs: 3 }).finish(false);
    expect(asked).toEqual([{ id: self.Id, tail: 40 }]);
    expect(r.log_tail).toHaveLength(40);
    expect(r.log_tail!.at(-2)).toBe('line 44');
    expect(r.log_tail!.at(-1)).not.toContain('a'.repeat(36));
    // Read before the restore helper starts (it takes the container away).
    const firstCreate = d.calls.findIndex((c) => c.path.startsWith('/containers/create?name=vibem-node-restore-'));
    expect(firstCreate).toBeGreaterThan(-1);
    const broken = Object.assign(withOld(true), { logs: () => Promise.reject(new Error('no such container')) });
    const r2 = await new SelfUpdater({ selfContainer: 'aaaabbbbcccc', docker: broken, delayMs: 3 }).finish(false);
    expect(r2).toMatchObject({ action: 'restoring' });
    expect(r2.log_tail).toBeUndefined();
    // A confirm reads no log.
    asked.length = 0;
    expect((await new SelfUpdater({ selfContainer: 'x', docker: withLogs }).finish(true)).log_tail).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('passes VIBEM_KEEP_OLD to the swap helper when asked', async () => {
    const d = fakeDocker();
    await new SelfUpdater({ selfContainer: 'aaaabbbbcccc', docker: d }).start({
      image: 'reg/ns/vibemachine:0.4.1-amd64',
      registry: null,
      username: null,
      password: null,
      keep_old: true,
    });
    const create = d.calls.find((c) => c.path.startsWith('/containers/create?name=vibem-node-update-'))!;
    expect(create.body!.Env).toContain('VIBEM_KEEP_OLD=1');
  });
});
