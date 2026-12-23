// VM-2254: the run and deploy sockets judge a request body by the field names the daemon would read, and forward
// exactly what they judged.
import { createServer, request, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COMPOSE_PROJECT_LABEL } from './deploy-policy.js';
import { DeployDockerProxy } from './deploy-proxy.js';
import { canonicalBody, CONTAINER_CREATE, ownedLabelFilter } from './proxy-policy.js';
import { RunDockerProxy } from './socket-proxy.js';

const RUN_ID = '01M8PROXYTEST0000000000000';
const OWNED = Object.fromEntries(ownedLabelFilter(RUN_ID).map((l) => l.split('=') as [string, string]));
const MB = 1024 * 1024;

type Body = Record<string, unknown>;

describe('Docker socket proxies: request body field names (VM-2254)', () => {
  let dir: string;
  let daemon: Server;
  /** Bodies of the POSTs that reached the daemon, by path. */
  let posted: { path: string; body: Body }[];
  let run: RunDockerProxy;
  let deploy: DeployDockerProxy;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-proxy-fields-'));
    posted = [];
    daemon = createServer((req, res) => {
      let text = '';
      req.on('data', (d: Buffer) => (text += d.toString('utf8')));
      req.on('end', () => {
        const path = new URL(req.url ?? '/', 'http://d').pathname.replace(/^\/v\d+\.\d+/, '');
        const json = (status: number, body: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        if (req.method === 'POST') {
          posted.push({ path, body: JSON.parse(text || '{}') as Body });
          return json(201, { Id: 'new' });
        }
        if (path === '/containers/mine/json') return json(200, { Id: 'mine', Config: { Labels: OWNED } });
        if (path === '/networks/net1') return json(200, { Id: 'net1', Labels: OWNED });
        if (path === '/volumes') return json(200, { Volumes: [] });
        if (path === '/containers/json' || path === '/networks') return json(200, []);
        return json(404, { message: 'no' });
      });
    });
    const daemonSocket = join(dir, 'daemon.sock');
    await new Promise<void>((resolve) => daemon.listen(daemonSocket, resolve));
    run = new RunDockerProxy({
      daemonSocket,
      socketPath: join(dir, 'r', 'run.sock'),
      runContainer: 'vibem-run-proxytest',
      run: { runId: RUN_ID, projectId: 'p', network: 'vibem-proj-shop', restricted: true, memLimitMb: 1024 },
    });
    deploy = new DeployDockerProxy({
      daemonSocket,
      socketPath: join(dir, 'd', 'deploy.sock'),
      target: {
        name: 'dev',
        composeProject: 'vibem-dev',
        ports: [3100],
        binds: [],
        volumes: [],
        imageRepos: [],
        env: {},
      },
    });
    await run.start();
    await deploy.start();
  });

  afterEach(async () => {
    await run.close();
    await deploy.close();
    daemon.closeAllConnections();
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  const post = (socketPath: string, path: string, body: unknown, type?: string): Promise<number> =>
    new Promise((resolve, reject) => {
      const req = request(
        { socketPath, method: 'POST', path: `/v1.47${path}`, headers: type ? { 'content-type': type } : {} },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  const runCreate = (hc: Body) => post(run.socketPath, '/containers/create', { Image: 'x', HostConfig: hc });
  const deployCreate = (hc: Body) =>
    post(deploy.socketPath, '/containers/create?name=vibem-dev-x-1', {
      Labels: { [COMPOSE_PROJECT_LABEL]: 'vibem-dev' },
      HostConfig: { Memory: 64 * MB, ...hc },
    });

  /** Refused by both sockets in the documented spelling; so in any other. */
  const refused: Body = {
    Privileged: true,
    CapAdd: ['SYS_ADMIN'],
    Devices: [{ PathOnHost: '/dev/kmsg' }],
    DeviceCgroupRules: ['a *:* rwm'],
    DeviceRequests: [{ Driver: 'nvidia' }],
    VolumesFrom: ['other'],
    Links: ['other:x'],
    PidMode: 'host',
    IpcMode: 'host',
    UTSMode: 'host',
    UsernsMode: 'host',
    CgroupnsMode: 'host',
    Cgroup: 'container:other',
    CgroupParent: '/',
    Runtime: 'other',
    Sysctls: { 'net.ipv4.ip_forward': '1' },
    SecurityOpt: ['seccomp=unconfined'],
    MaskedPaths: [],
    ReadonlyPaths: [],
    Binds: ['/:/host:rw'],
    Mounts: [{ Type: 'bind', Source: '/', Target: '/host' }],
    NetworkMode: 'host',
  };
  it.each(Object.keys(refused))('HostConfig.%s is refused in every spelling', async (key) => {
    for (const k of [key, key.toLowerCase(), key.toUpperCase(), key.replace(/s/i, '\u017f').replace(/k/i, '\u212a')]) {
      expect(await runCreate({ [k]: refused[key] }), `run: ${k}`).toBe(403);
      expect(await deployCreate({ [k]: refused[key] }), `deploy: ${k}`).toBe(403);
    }
    expect(posted).toEqual([]);
  });

  it('nested and top-level fields too', async () => {
    expect(await post(run.socketPath, '/containers/create', { hostconfig: { Privileged: true } })).toBe(403);
    expect(await post(run.socketPath, '/containers/create', { labels: { 'vibem.run': 'other' } })).toBe(403);
    expect(
      await post(run.socketPath, '/containers/create', { networkingconfig: { endpointsconfig: { other: {} } } }),
    ).toBe(403);
    const mounts = [
      { type: 'bind', source: '/', Target: '/host' },
      { Type: 'volume', volumeoptions: { driverconfig: { Name: 'local' } } },
    ];
    for (const mount of mounts) {
      expect(await runCreate({ Mounts: [mount] })).toBe(403);
      expect(await deployCreate({ Mounts: [mount] })).toBe(403);
    }
    expect(await deployCreate({ portbindings: { '22/tcp': [{ hostport: '22' }] } })).toBe(403);
    expect(await deployCreate({ publishallports: true })).toBe(403);
    expect(posted).toEqual([]);
  });

  it('a field given in two spellings is refused', async () => {
    expect(await runCreate({ Memory: MB * 64, memory: MB * 9000 })).toBe(400);
    expect(await runCreate({ PortBindings: { '80/tcp': [{ HostIp: '', hostip: '0.0.0.0' }] } })).toBe(400);
    expect(await deployCreate({ memory: 0 })).toBe(400);
    expect(await post(run.socketPath, '/networks/create', { Name: 'n', Driver: 'bridge', driver: 'host' })).toBe(400);
    expect(posted).toEqual([]);
  });

  it('list fields must be lists', async () => {
    for (const key of ['CapAdd', 'SecurityOpt', 'Binds', 'Mounts']) {
      expect(await runCreate({ [key]: 'x' }), key).toBe(400);
      expect(await deployCreate({ [key]: 'x' }), key).toBe(400);
    }
    expect(posted).toEqual([]);
  });

  it('exec, network and volume bodies', async () => {
    expect(await post(run.socketPath, '/containers/mine/exec', { Cmd: ['id'], privileged: true })).toBe(403);
    expect(await post(run.socketPath, '/networks/net1/connect', { container: 'other' })).toBe(404);
    expect(await post(run.socketPath, '/networks/net1/connect', { Container: 'mine', container: 'other' })).toBe(400);
    const labels = { [COMPOSE_PROJECT_LABEL]: 'vibem-dev' };
    const own = { Name: 'vibem-dev_x', Labels: labels };
    for (const [path, extra] of [
      ['/networks/create', { driver: 'macvlan' }],
      ['/networks/create', { options: { parent: 'eth0' } }],
      ['/networks/create', { configfrom: { Network: 'x' } }],
      ['/volumes/create', { driver: 'nfs' }],
      ['/volumes/create', { driveropts: { type: 'none', o: 'bind', device: '/' } }],
    ] as const) {
      expect(await post(run.socketPath, path, { Name: 'n', ...extra })).toBe(403);
      expect(await post(deploy.socketPath, path, { ...own, ...extra })).toBe(403);
    }
    expect(posted).toEqual([]);
  });

  it('form-encoded bodies are not passed on (VM-2852)', async () => {
    for (const type of [
      'application/x-www-form-urlencoded',
      'Application/X-WWW-Form-Urlencoded; a=b',
      'multipart/form-data; boundary=x',
    ]) {
      for (const path of ['/build?remote=x', '/images/app/tag?repo=app&tag=1', '/images/create?fromImage=x']) {
        expect(await post(run.socketPath, path, {}, type), `run: ${path} ${type}`).toBe(415);
      }
      expect(await post(deploy.socketPath, '/build?remote=x', {}, type), `deploy: ${type}`).toBe(415);
    }
    expect(posted).toEqual([]);
    expect(await post(run.socketPath, '/build?remote=x', {}, 'application/x-tar')).toBe(201);
    // Bodies the proxy reads go on as JSON whatever the client calls them (curl -d).
    expect(await post(run.socketPath, '/volumes/create', { Name: 'v' }, 'application/x-www-form-urlencoded')).toBe(201);
  });

  it('forwards the checked spelling, other fields and data keys as given', async () => {
    const env = { Image: 'x', Env: ['A=1'], Labels: { Team: 'a', team: 'b' } };
    const hc = {
      memory: 64 * MB,
      capadd: null,
      MaskedPaths: null,
      ReadonlyPaths: null,
      binds: [],
      portbindings: { '80/tcp': [{ hostport: '80' }] },
    };
    expect(await post(run.socketPath, '/containers/create', { ...env, hostConfig: hc })).toBe(201);
    const body = posted[0]!.body;
    expect(body).toMatchObject(env);
    expect(body).not.toHaveProperty('hostConfig');
    expect(body.HostConfig).toMatchObject({
      Memory: 64 * MB,
      CapAdd: null,
      Binds: [],
      PortBindings: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '80' }] },
      NetworkMode: 'vibem-proj-shop',
    });
    expect(body.HostConfig).not.toHaveProperty('memory');
    expect(await post(run.socketPath, '/networks/create', { Name: 'n', internal: false })).toBe(201);
    expect(posted.find((p) => p.path === '/networks/create')!.body).toMatchObject({ Internal: true });
  });

  it('keeps a documented body as it is', () => {
    const body = { Image: 'x', HostConfig: { Binds: null, Mounts: [{ Type: 'tmpfs', Target: '/t' }], Tmpfs: {} } };
    expect(canonicalBody(body, CONTAINER_CREATE)).toEqual(body);
  });
});
