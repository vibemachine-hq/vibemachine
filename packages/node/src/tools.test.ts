import { mkdir, mkdtemp, readlink, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeDataDir } from './data-dir.js';
import { compareVersions, npmRegistry, ToolManager, type ToolInstaller } from './tools.js';

let tmp: string;
let data: NodeDataDir;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-tools-'));
  data = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
  await data.init();
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** Fake npm: writes `bin/<exe>` with the version; `broken` versions install but print a wrong version. */
function fakeInstaller(opts: { broken?: string[]; failing?: string[] } = {}) {
  const installs: string[] = [];
  const installer: ToolInstaller = {
    async install(pkg, version, dir) {
      installs.push(`${pkg}@${version}`);
      if (opts.failing?.includes(version)) throw new Error('npm ERR! 404');
      await mkdir(join(dir, 'bin'), { recursive: true });
      await writeFile(join(dir, 'bin', 'VERSION'), opts.broken?.includes(version) ? 'garbage' : version);
    },
    async smoke(dir) {
      const { readFile } = await import('node:fs/promises');
      return `${await readFile(join(dir, 'bin', 'VERSION'), 'utf8')} (Claude Code)`;
    },
  };
  return { installer, installs };
}

const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

describe('ToolManager (task 211)', () => {
  it('ensureCurrent: first use installs the latest once (concurrent callers share it); failures leave nothing (task 259)', async () => {
    const { installer, installs } = fakeInstaller({ failing: ['0.9.0'] });
    let latest = '0.172.0';
    const tools = new ToolManager({ dataDir: data, registry: { latest: () => Promise.resolve(latest) }, installer });
    expect(await Promise.all([tools.ensureCurrent('codex'), tools.ensureCurrent('codex')])).toEqual(['0.172.0', null]);
    expect(installs).toEqual(['@openai/codex@0.172.0']);
    expect(await data.currentTool('codex')).toBe('0.172.0');
    latest = '0.180.0';
    expect(await tools.ensureCurrent('codex')).toBeNull(); // present: no update here (that is task 279's job)
    latest = '0.9.0';
    await expect(tools.ensureCurrent('claude')).rejects.toMatchObject({ code: 'install_failed' });
    expect(await data.currentTool('claude')).toBeUndefined();
    const offline = new ToolManager({
      dataDir: data,
      registry: { latest: () => Promise.reject(new Error('ENOTFOUND')) },
      installer,
    });
    await expect(offline.ensureCurrent('claude')).rejects.toThrow(
      /looking up @anthropic-ai\/claude-code failed: ENOTFOUND/,
    );
    await expect(offline.ensureCurrent('nope')).rejects.toMatchObject({ code: 'unknown_tool' });
  });

  it('installs the latest version, smoke-tests it, switches current and keeps the previous two', async () => {
    let latest = '2.1.0';
    const { installer, installs } = fakeInstaller();
    const tools = new ToolManager({ dataDir: data, registry: { latest: () => Promise.resolve(latest) }, installer });
    expect(await tools.update('claude')).toEqual({
      name: 'claude',
      previous: null,
      current: '2.1.0',
      action: 'installed',
      smoke: '2.1.0 (Claude Code)',
      removed: [],
    });
    for (latest of ['2.1.1', '2.2.0', '2.10.0']) await tools.update('claude');
    expect(await readlink(join(data.path('tools'), 'claude', 'current'))).toBe('2.10.0');
    // current + 2 previous; the oldest went.
    expect((await tools.list()).find((t) => t.name === 'claude')).toEqual({
      name: 'claude',
      package: '@anthropic-ai/claude-code',
      current: '2.10.0',
      versions: ['2.1.1', '2.2.0', '2.10.0'],
    });
    expect(installs).toEqual(['2.1.0', '2.1.1', '2.2.0', '2.10.0'].map((v) => `@anthropic-ai/claude-code@${v}`));
    // Same version again: nothing to do.
    expect((await tools.update('claude')).action).toBe('unchanged');
    // An installed older version is switched to without reinstalling.
    expect(await tools.update('claude', '2.2.0')).toMatchObject({
      action: 'switched',
      previous: '2.10.0',
      current: '2.2.0',
    });
    expect(installs).toHaveLength(4);
  });

  it('a failing smoke test or install keeps the old version and removes the new directory', async () => {
    const { installer } = fakeInstaller({ broken: ['2.2.0'], failing: ['2.3.0'] });
    const tools = new ToolManager({ dataDir: data, registry: { latest: () => Promise.resolve('2.1.0') }, installer });
    await tools.update('claude');
    await expect(tools.update('claude', '2.2.0')).rejects.toMatchObject({ code: 'smoke_failed' });
    await expect(tools.update('claude', '2.3.0')).rejects.toMatchObject({
      code: 'install_failed',
      message: expect.stringContaining('npm ERR! 404'),
    });
    expect(await data.currentTool('claude')).toBe('2.1.0');
    expect(await exists(join(data.path('tools'), 'claude', '2.2.0'))).toBe(false);
    expect(await exists(join(data.path('tools'), 'claude', '2.3.0'))).toBe(false);
  });

  it('rolls back to the newest older version or a given one; never removes versions live sessions use', async () => {
    let latest = '1.0.0';
    const { installer } = fakeInstaller();
    const inUse: Record<string, string[]> = { codex: ['1.0.0'] };
    const tools = new ToolManager({
      dataDir: data,
      registry: { latest: () => Promise.resolve(latest) },
      installer,
      inUse: () => inUse,
      keepPrevious: 1,
    });
    for (latest of ['1.0.0', '1.1.0', '1.2.0', '1.3.0']) await tools.update('codex');
    // keep 1 previous (1.2.0) + the one a session runs (1.0.0); 1.1.0 went.
    expect((await tools.list()).find((t) => t.name === 'codex')?.versions).toEqual(['1.0.0', '1.2.0', '1.3.0']);
    expect(await tools.rollback('codex')).toMatchObject({ previous: '1.3.0', current: '1.2.0', action: 'switched' });
    expect(await tools.rollback('codex', '1.0.0')).toMatchObject({ current: '1.0.0' });
    await expect(tools.rollback('codex')).rejects.toMatchObject({ code: 'not_installed' });
    await expect(tools.rollback('codex', '9.9.9')).rejects.toMatchObject({ code: 'not_installed' });
  });

  it('refuses unknown tools, bad versions and a second update of the same tool at once', async () => {
    let release!: () => void;
    const slow: ToolInstaller = {
      install: (_p, _v, dir) =>
        new Promise((r) => {
          release = () => void mkdir(join(dir, 'bin'), { recursive: true }).then(() => r());
        }),
      smoke: () => Promise.resolve('3.0.0'),
    };
    const tools = new ToolManager({
      dataDir: data,
      registry: { latest: () => Promise.resolve('3.0.0') },
      installer: slow,
    });
    await expect(tools.update('vim')).rejects.toMatchObject({ code: 'unknown_tool' });
    await expect(tools.update('claude', '../x')).rejects.toMatchObject({ code: 'bad_version' });
    const first = tools.update('claude');
    await new Promise((r) => setTimeout(r, 20));
    await expect(tools.update('claude')).rejects.toMatchObject({ code: 'busy' });
    release();
    expect((await first).current).toBe('3.0.0');
  });

  it('orders versions numerically with pre-releases first; reads the npm registry', async () => {
    expect(['2.10.0', '2.9.1', '2.10.0-beta.2', '2.10.0-beta.10'].sort(compareVersions)).toEqual([
      '2.9.1',
      '2.10.0-beta.2',
      '2.10.0-beta.10',
      '2.10.0',
    ]);
    const asked: string[] = [];
    const registry = npmRegistry('https://registry.example/', (async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify({ version: '2.1.400' }), { status: 200 });
    }) as typeof fetch);
    expect(await registry.latest('@anthropic-ai/claude-code')).toBe('2.1.400');
    expect(asked).toEqual(['https://registry.example/@anthropic-ai%2fclaude-code/latest']);
  });
});

describe('ToolManager pins (task 280)', () => {
  it('ensure installs a pinned version without switching current; updates keep pinned versions', async () => {
    let latest = '1.0.0';
    const { installer, installs } = fakeInstaller();
    const tools = new ToolManager({
      dataDir: data,
      registry: { latest: () => Promise.resolve(latest) },
      installer,
      keepPrevious: 0,
    });
    await tools.update('claude');
    expect(await tools.ensure('claude', '0.9.0')).toBe(true);
    expect(await tools.ensure('claude', '0.9.0')).toBe(false);
    expect(await data.currentTool('claude')).toBe('1.0.0');
    expect(installs).toEqual(['@anthropic-ai/claude-code@1.0.0', '@anthropic-ai/claude-code@0.9.0']);
    latest = '1.1.0';
    // keepPrevious 0: the previous current (1.0.0) stays as the rollback target (task 284), the pinned 0.9.0 too.
    expect((await tools.update('claude', undefined, ['0.9.0'])).removed).toEqual([]);
    latest = '1.2.0';
    expect((await tools.update('claude', undefined, ['0.9.0'])).removed).toEqual(['1.0.0']);
    expect((await tools.list()).find((t) => t.name === 'claude')?.versions).toEqual(['0.9.0', '1.1.0', '1.2.0']);
  });

  it('a downgrade keeps newer versions and the previous current; non-semver versions are never pruned (task 284)', async () => {
    const { installer } = fakeInstaller();
    const tools = new ToolManager({ dataDir: data, registry: { latest: () => Promise.resolve('0.172.0') }, installer });
    // The test kit's `mock` as current (SPEC §17.31).
    await mkdir(join(await data.toolVersionDir('codex', 'mock'), 'bin'), { recursive: true });
    await data.activateTool('codex', 'mock');
    expect((await tools.update('codex', '0.171.0')).removed).toEqual([]);
    expect((await tools.update('codex')).removed).toEqual([]);
    expect(await tools.update('codex', '0.170.0')).toMatchObject({ current: '0.170.0', removed: [] });
    expect((await tools.list()).find((t) => t.name === 'codex')?.versions).toEqual([
      '0.170.0',
      '0.171.0',
      '0.172.0',
      'mock',
    ]);
    // The way back is still there.
    expect(await tools.rollback('codex', '0.172.0')).toMatchObject({ current: '0.172.0', action: 'switched' });
    for (const v of ['0.173.0', '0.174.0', '0.175.0']) await tools.update('codex', v);
    // Older semver beyond current + 2 previous go (0.170.0, 0.171.0, 0.172.0); mock stays.
    expect((await tools.list()).find((t) => t.name === 'codex')?.versions).toEqual([
      '0.173.0',
      '0.174.0',
      '0.175.0',
      'mock',
    ]);
  });

  it('a run start waits for a running update of the same tool instead of failing busy', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { installer } = fakeInstaller();
    const slow: ToolInstaller = {
      install: async (pkg, v, dir) => {
        if (v === '2.0.0') await gate;
        await installer.install(pkg, v, dir);
      },
      smoke: installer.smoke,
    };
    const tools = new ToolManager({
      dataDir: data,
      registry: { latest: () => Promise.resolve('2.0.0') },
      installer: slow,
    });
    const update = tools.update('codex');
    await new Promise((r) => setTimeout(r, 10));
    const pinned = tools.ensure('codex', '1.5.0');
    release();
    await update;
    expect(await pinned).toBe(true);
  });
});

describe('containerToolInstaller labels (task 285)', () => {
  it('labels install containers with the node id so a restarted node reaps its leftovers', async () => {
    const { FakeRuntime } = await import('@vibem/shared/testing');
    const runtime = new FakeRuntime();
    runtime.script({ output: [], exitCode: 0 });
    const { containerToolInstaller } = await import('./tools.js');
    await containerToolInstaller({ runtime, image: 'img', nodeId: 'NODE1' }).install('pkg', '1.0.0', '/tmp/x');
    expect(runtime.started[0]!.labels).toMatchObject({ 'vibem.kind': 'job', 'vibem.node': 'NODE1' });
  });
});
