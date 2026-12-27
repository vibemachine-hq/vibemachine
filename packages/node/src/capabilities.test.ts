import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NODE_CAPABILITIES, nodeCapabilities, sameKernelDocker } from './capabilities.js';
import { NodeDataDir } from './data-dir.js';
import { DockerEngine } from './docker/engine.js';
import type { RunExecutorOptions } from './runs.js';
import { ToolManager, ToolSets, type ToolInstaller } from './tools.js';

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('nodeCapabilities (task 254)', () => {
  it('sets every capability, with Docker defaults and the secrets opt-in from the env', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-caps-'));
    const dataDir = new NodeDataDir(join(dir, 'node'));
    const caps = nodeCapabilities({ dataDir, env: { VIBEM_NODE_SECRETS_INSECURE: 'yes' } });
    expect(Object.keys(caps).sort()).toEqual([...NODE_CAPABILITIES].sort());
    for (const k of NODE_CAPABILITIES) expect(caps[k]).toBeDefined();
    expect(caps.allowInsecureSecrets).toBe(true);
    expect(nodeCapabilities({ dataDir, env: {} }).allowInsecureSecrets).toBe(false);
  });

  it('wipes the accounts of its data dir', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-caps-'));
    const dataDir = new NodeDataDir(join(dir, 'node'));
    await dataDir.init();
    await mkdir(join(dataDir.path('accounts'), 'codex-pi', 'codex'), { recursive: true });
    const caps = nodeCapabilities({ dataDir, env: {} });
    expect(await caps.wipeAccounts()).toEqual({ removed: ['codex-pi'], busy: [] });
    expect(await readdir(dataDir.path('accounts'))).toEqual([]);
  });

  it('writes what happened to the sessions of the previous node process to the node log (VM-2232)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-caps-'));
    const dataDir = new NodeDataDir(join(dir, 'node'));
    await dataDir.init();
    const [idle, lost, stray] = ['1', '2', '3'].map((n) => `01M8A0000000000000000RVN0${n}`) as [string, string, string];
    const states = join(dataDir.path('terminals'), 'runs');
    await mkdir(states, { recursive: true });
    for (const id of [idle, lost, stray]) {
      const sessionDir = join(dataDir.path('workspaces'), 'alpha', 'sessions', id);
      await mkdir(sessionDir, { recursive: true });
      if (id === stray) continue; // no bookkeeping: a leftover dir
      await writeFile(
        join(states, `${id}.json`),
        JSON.stringify({
          run: { id, project_id: 'P1', project_slug: 'alpha', branch: `vibem/run-${id}`, repos: [], memory_mb: 512 },
          ws: { dir: sessionDir, repos: [], mounts: [], env: {}, user: '1000:1000' },
        }),
      );
    }
    const logs: string[] = [];
    const caps = nodeCapabilities({ dataDir, env: {}, runtime: new FakeRuntime(), log: (m) => logs.push(m) });
    caps.runs.attach({
      requestSecrets: (id) =>
        Promise.reject(
          Object.assign(new Error(`run ${id} is ${id === idle ? 'idle' : 'done'}`), { code: 'forbidden' }),
        ),
      runEvent: () => Promise.resolve(),
      closeRun: () => Promise.resolve(),
      reportRun: () => undefined,
    });
    await caps.runs.reapOrphans();
    await vi.waitFor(() => {
      expect(logs).toContain(`removed 1 leftover session dir(s): ${stray}`);
      expect(logs).toContain(
        `run ${idle}: its session ended with the previous node process; kept for its next message`,
      );
      expect(logs).toContain(`run ${lost}: not salvaged (run ${lost} is done); removing its session dir`);
    });
    await vi.waitFor(async () =>
      expect(await readdir(join(dataDir.path('workspaces'), 'alpha', 'sessions'))).toEqual([idle]),
    );
  });

  describe('component messages reach the node log (VM-2233)', () => {
    const ID = '01M8B0000000000000000000BR';
    const PROJECT = '01M8P0000000000000000000PJ';
    const setup = async (runtime = new FakeRuntime(), extra: Partial<Parameters<typeof nodeCapabilities>[0]> = {}) => {
      dir = await mkdtemp(join(tmpdir(), 'vibem-caps-'));
      const dataDir = new NodeDataDir(join(dir, 'node'));
      await dataDir.init();
      const logs: string[] = [];
      const caps = nodeCapabilities({
        dataDir,
        env: {},
        runtime,
        log: (m) => logs.push(m),
        toolRegistry: { latest: () => Promise.resolve('1.0.0') },
        toolInstaller: {
          install: async (_pkg, _version, d) => void (await mkdir(join(d, 'bin'), { recursive: true })),
          smoke: () => Promise.resolve('1.0.0'),
        },
        ...extra,
      });
      return { caps, dataDir, logs };
    };

    it('tools: a version change and its conformance check', async () => {
      const { caps, dataDir, logs } = await setup(undefined, {
        conformanceRunner: { run: () => Promise.resolve({ lines: [], exitCode: 1 }) },
      });
      const login = join(dataDir.path('accounts'), 'acc1', 'codex');
      await mkdir(login, { recursive: true });
      await writeFile(join(login, 'auth.json'), '{}');
      await caps.tools.update('codex', undefined, [], { conformance: true });
      expect(logs).toContain('tool codex: none → 1.0.0');
      expect(logs).toContainEqual(expect.stringMatching(/^conformance codex 1\.0\.0 \(acc1\): failed/));
    });

    it('login and setup-token: the steps, never the code or the token', async () => {
      const url = 'https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y';
      const token = `sk-ant-oat01-${'A'.repeat(95)}`; // secret-scan: allow (fake)
      const runtime = new FakeRuntime()
        .script({
          output: ['https://auth.openai.com/codex/device', 'Enter this one-time code', 'QX7P-4F2K9'],
          exitCode: 0,
        })
        .script({
          output: [url, 'Paste code here if prompted >'],
          hang: true,
          echo: (d) => (d === '\r' ? [token] : []),
        });
      const { caps, logs } = await setup(runtime);
      const prompt = await caps.accountLogin({ id: ID, name: 'acc1' }, 'codex', () => undefined);
      expect(prompt).toMatchObject({ code: 'QX7P-4F2K9' });
      await vi.waitFor(() => expect(logs).toContain(`login of ${ID} ended`));
      expect(logs).toContain(`login of ${ID}: installed codex 1.0.0 (first use)`);

      await caps.setupToken.start('L1');
      await expect(caps.setupToken.code('L1', 'abc#def')).resolves.toEqual({ token });
      expect(logs).toContain('claude setup-token L1 produced a token');
      expect(logs.join('\n')).not.toMatch(/QX7P|sk-ant|abc#def|https:/);
    });

    it('nix: a package that failed', async () => {
      const { caps, dataDir, logs } = await setup(undefined, {
        nixRunner: {
          run: async (script) => {
            if (script.includes('VIBEM_FAIL')) return 'VIBEM_FAIL shared nope error: no attribute nope';
            await mkdir(join(dataDir.path('nix'), 'var', 'nix', 'profiles', 'default'), { recursive: true });
            return '';
          },
        },
      });
      await caps.packages.converge({ revision: 'a'.repeat(40), profiles: [{ scope: 'shared', attrs: ['nope'] }] });
      expect(logs).toContain('nix: shared nope failed: error: no attribute nope');
    });

    it('browsers: a session that exited', async () => {
      const runtime = new FakeRuntime().script({ hang: true });
      const { caps, logs } = await setup(runtime, { tunnel: () => Promise.resolve({ host: '127.0.0.1', port: 9222 }) });
      vi.stubGlobal('fetch', () => Promise.resolve(new Response('{"Browser":"HeadlessChrome/1"}')));
      await caps.browsers.open({ id: ID, project_id: PROJECT, persistent: false, memory_mb: 512, idle_minutes: 30 });
      runtime.exit();
      await vi.waitFor(() => expect(logs).toContain(`browser ${ID}: exited`));
    });

    it('terminals: a workspace that could not be closed', async () => {
      const { caps, logs } = await setup();
      const socket = new PassThrough();
      vi.spyOn(DockerEngine.prototype, 'json').mockResolvedValue({
        Id: 'c1',
        Name: '/c1',
        State: { Running: true },
        Config: { Labels: { 'vibem.managed': 'true', 'vibem.kind': 'run' } },
      });
      vi.spyOn(DockerEngine.prototype, 'execTty').mockResolvedValue({ execId: 'e1', socket } as never);
      vi.spyOn(caps.runs, 'workspaceShell').mockResolvedValue({
        container: 'c1',
        env: {},
        close: () => Promise.reject(new Error('disk full')),
      } as never);
      await caps.terminals.open({
        id: ID,
        kind: 'workspace',
        cols: 80,
        rows: 24,
        idle_minutes: 30,
        workspace: { id: ID, project_id: PROJECT },
      } as never);
      socket.destroy();
      await vi.waitFor(() => expect(logs).toContain(`terminal ${ID}: closing the workspace failed: disk full`));
    });
  });

  it('a macOS host runtime gets its own darwin tool set, installed natively (VM-2169); Linux host runs share tools/', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-caps-'));
    const dataDir = new NodeDataDir(join(dir, 'node'));
    await dataDir.init();
    const installs: string[] = [];
    const installer = (tag: string): ToolInstaller => ({
      install: async (pkg, version, d) => {
        installs.push(`${tag} ${pkg}@${version} ${d}`);
        await mkdir(join(d, 'bin'), { recursive: true });
      },
      smoke: () => Promise.resolve('1.0.0'),
    });
    const hostRuntime = {} as never;
    const opts = (caps: ReturnType<typeof nodeCapabilities>) =>
      (caps.runs as unknown as { opts: RunExecutorOptions }).opts;
    const mac = nodeCapabilities({
      dataDir,
      env: {},
      hostRuntime,
      hostToolPlatform: 'darwin-arm64',
      hostToolInstaller: installer('native'),
      toolInstaller: installer('container'),
      toolRegistry: { latest: () => Promise.resolve('1.0.0') },
    });
    const hostTools = opts(mac).hostTools!;
    expect(hostTools.platform).toBe('darwin-arm64');
    expect(await hostTools.ensureProvider!('codex')).toBe('1.0.0');
    expect(await hostTools.ensureProvider!('fake')).toBeNull(); // not a catalog tool
    expect(installs).toEqual([
      `native @openai/codex@1.0.0 ${join(dataDir.root, 'tools-darwin-arm64', 'codex', '1.0.0')}`,
    ]);
    expect(await opts(mac).ensureProvider!('codex')).toBe('1.0.0'); // container runs: the Linux set, its installer
    expect(installs[1]).toBe(`container @openai/codex@1.0.0 ${join(dataDir.root, 'tools', 'codex', '1.0.0')}`);

    // The node channel's tool commands cover both sets (VM-2172).
    expect(mac.tools).toBeInstanceOf(ToolSets);
    expect((await mac.tools.list()).find((t) => t.name === 'codex')).toMatchObject({
      current: '1.0.0',
      sets: [
        { platform: 'linux', current: '1.0.0' },
        { platform: 'darwin-arm64', current: '1.0.0' },
      ],
    });

    const linux = nodeCapabilities({ dataDir, env: {}, hostRuntime, hostToolPlatform: 'linux' });
    expect(opts(linux).hostTools).toBeUndefined();
    expect(linux.tools).toBeInstanceOf(ToolManager);
  });

  it('a Linux node without Docker installs natively into tools/ only when it has the host runtime (VM-2711)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'vibem-caps-'));
    vi.stubEnv('DOCKER_HOST', `unix://${join(dir, 'none.sock')}`);
    const dataDir = new NodeDataDir(join(dir, 'node'));
    await dataDir.init();
    const installs: string[] = [];
    const input = {
      dataDir,
      env: {},
      hostToolPlatform: 'linux' as const,
      hostToolInstaller: {
        install: async (_pkg: string, _version: string, d: string) => {
          installs.push(d);
          await mkdir(join(d, 'bin'), { recursive: true });
        },
        smoke: () => Promise.resolve('1.0.0'),
      },
      toolRegistry: { latest: () => Promise.resolve('1.0.0') },
    };
    await expect(nodeCapabilities({ ...input, hostRuntime: null }).tools.update('codex')).rejects.toThrow(/none\.sock/);
    expect(installs).toEqual([]);
    const change = await nodeCapabilities({ ...input, hostRuntime: {} as never }).tools.update('codex', undefined, [], {
      conformance: true, // its call needs a container: skipped, not failed
    });
    expect(change).toMatchObject({ current: '1.0.0', conformance: { status: 'skipped' } });
    expect(installs).toEqual([join(dataDir.path('tools'), 'codex', '1.0.0')]);
  });
});

describe('sameKernelDocker (VM-1673)', () => {
  it('the stdin relay is for daemons on this kernel: not Docker Desktop, not an unknown daemon; asked once', async () => {
    let asked = 0;
    const engine = sameKernelDocker(() => {
      asked++;
      return Promise.resolve({ OperatingSystem: 'Debian GNU/Linux 13 (trixie)' });
    });
    expect(await engine()).toBe(true);
    expect(await engine()).toBe(true);
    expect(asked).toBe(1);
    expect(await sameKernelDocker(() => Promise.resolve({ OperatingSystem: 'Docker Desktop' }))()).toBe(false);
    expect(await sameKernelDocker(() => Promise.reject(new Error('no daemon')))()).toBe(false);
  });
});
