import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NODE_CAPABILITIES, nodeCapabilities, sameKernelDocker } from './capabilities.js';
import { NodeDataDir } from './data-dir.js';
import type { RunExecutorOptions } from './runs.js';
import { ToolManager, ToolSets, type ToolInstaller } from './tools.js';

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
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
