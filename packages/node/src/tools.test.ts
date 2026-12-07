import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readlink, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeDataDir } from './data-dir.js';
import {
  compareVersions,
  npmRegistry,
  TOOL_CATALOG,
  ToolManager,
  toolSessionEnv,
  type ToolInstaller,
} from './tools.js';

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
  const posts: (string | undefined)[] = [];
  const installer: ToolInstaller = {
    async install(pkg, version, dir, post) {
      installs.push(`${pkg}@${version}`);
      posts.push(post?.postInstall);
      if (opts.failing?.includes(version)) throw new Error('npm ERR! 404');
      await mkdir(join(dir, 'bin'), { recursive: true });
      await writeFile(join(dir, 'bin', 'VERSION'), opts.broken?.includes(version) ? 'garbage' : version);
    },
    async smoke(dir) {
      const { readFile } = await import('node:fs/promises');
      return `${await readFile(join(dir, 'bin', 'VERSION'), 'utf8')} (Claude Code)`;
    },
  };
  return { installer, installs, posts };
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
    // Exactly one of the two callers installs; which one wins the lock depends on timing (VM-479).
    const both = await Promise.all([tools.ensureCurrent('codex'), tools.ensureCurrent('codex')]);
    expect(both.filter((v) => v !== null)).toEqual(['0.172.0']);
    expect(both.filter((v) => v === null)).toHaveLength(1);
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

  it('reports the version line of the smoke test, not warnings around it (task 275)', async () => {
    const tools = new ToolManager({
      dataDir: data,
      registry: { latest: () => Promise.resolve('0.172.0') },
      installer: {
        install: (_p, _v, dir) => mkdir(join(dir, 'bin'), { recursive: true }).then(() => undefined),
        smoke: () =>
          Promise.resolve('WARNING: proceeding, even though we could not create PATH aliases\ncodex-cli 0.172.0'),
      },
    });
    expect((await tools.update('codex')).smoke).toBe('codex-cli 0.172.0');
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

describe('optional tools out of the image (task 288)', () => {
  it('playwright installs with its browser post-install step', async () => {
    const { installer, installs, posts } = fakeInstaller();
    const tools = new ToolManager({ dataDir: data, registry: { latest: () => Promise.resolve('1.65.1') }, installer });
    expect(await tools.ensureCurrent('playwright')).toBe('1.65.1');
    expect(await tools.ensureCurrent('codex')).toBe('1.65.1');
    expect(installs).toEqual(['playwright@1.65.1', '@openai/codex@1.65.1']);
    expect(posts[0]).toMatch(/playwright" install chromium/);
    expect(posts[0]).toMatch(/PLAYWRIGHT_BROWSERS_PATH="\$TOOL_DIR\/browsers"/);
    expect(posts[0]).toMatch(/bin\/chromium/);
    expect(posts[1]).toBeUndefined();
    expect((await tools.list()).map((t) => t.name)).toEqual([
      'axe',
      'claude',
      'codex',
      'lighthouse',
      'opencode',
      'playwright',
      'playwright-firefox',
      'playwright-webkit',
    ]);
    expect(toolSessionEnv('playwright', '/vibem/tools/playwright/1.65.1')).toEqual({
      PLAYWRIGHT_BROWSERS_PATH: '/vibem/tools/playwright/1.65.1/browsers',
    });
    expect(toolSessionEnv('codex', '/x')).toEqual({});
  });

  it('opencode (VM-1154): the launcher package, then the other platform packages pruned', async () => {
    const { installer, installs, posts } = fakeInstaller();
    const tools = new ToolManager({ dataDir: data, registry: { latest: () => Promise.resolve('2.4.5') }, installer });
    expect(await tools.ensureCurrent('opencode')).toBe('2.4.5');
    expect(installs).toEqual(['@opencode/cli@2.4.5']);
    // The binary is checked before and after the platform packages go (the launcher copied its own one).
    expect(posts[0]).toBe(
      [
        'set -eu',
        '"$TOOL_DIR/bin/opencode" --version >/dev/null',
        'rm -rf "$TOOL_DIR/lib/node_modules/@opencode/cli/node_modules/@opencode"',
        '"$TOOL_DIR/bin/opencode" --version',
      ].join('\n'),
    );
    expect(TOOL_CATALOG.opencode).toMatchObject({ bin: 'opencode', category: 'provider', recommended: false });
  });

  it('the container installer runs npm and the post-install step in one container with TOOL_DIR', async () => {
    const { FakeRuntime } = await import('@vibem/shared/testing');
    const runtime = new FakeRuntime();
    runtime.script({ output: [], exitCode: 0 });
    runtime.script({ output: [], exitCode: 0 });
    const { containerToolInstaller } = await import('./tools.js');
    const installer = containerToolInstaller({ runtime, image: 'img' });
    await installer.install('playwright', '1.65.1', '/d/tools/playwright/1.65.1', { postInstall: 'echo post' });
    const started = runtime.started[0]!;
    expect(started.argv.slice(0, 2)).toEqual(['sh', '-euc']);
    expect(started.argv[2]).toMatch(/^npm install -g --prefix "\$TOOL_DIR" .* "\$TOOL_PKG"\necho post$/);
    expect(started.env).toMatchObject({ TOOL_DIR: '/d/tools/playwright/1.65.1', TOOL_PKG: 'playwright@1.65.1' });
    expect(started.mounts).toEqual([
      { source: '/d/tools/playwright/1.65.1', target: '/d/tools/playwright/1.65.1', readonly: false },
    ]);
    await installer.install('pkg', '1.0.0', '/tmp/x');
    expect(runtime.started[1]!.argv[0]).toBe('npm');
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

describe('binary MCP installs (task 291)', () => {
  const gitea = {
    kind: 'binary',
    package: 'https://gitea.com/gitea/gitea-mcp/releases/download/v{version}/gitea-mcp_Linux_{arch}.tar.gz',
    version: '1.13.0',
    arch: { arm64: 'arm64', amd64: 'x86_64' },
    sha256: { arm64: 'a'.repeat(64) },
    checksums: 'https://gitea.com/gitea/gitea-mcp/releases/download/v{version}/gitea-mcp_{version}_checksums.txt',
  };

  it('resolves the asset of the node arch (url, sha256, checksums, member = command by default)', async () => {
    const { mcpToolSpec, nodeArch } = await import('./tools.js');
    const arm = mcpToolSpec({ name: 'gitea', command: 'gitea-mcp', install: gitea }, 'arm64')!;
    expect(arm).toMatchObject({ tool: 'mcp-gitea', version: '1.13.0', spec: { kind: 'binary', bin: 'gitea-mcp' } });
    expect(arm.spec.binary).toEqual({
      url: 'https://gitea.com/gitea/gitea-mcp/releases/download/v1.13.0/gitea-mcp_Linux_arm64.tar.gz',
      sha256: 'a'.repeat(64),
      checksumsUrl: 'https://gitea.com/gitea/gitea-mcp/releases/download/v1.13.0/gitea-mcp_1.13.0_checksums.txt',
      member: 'gitea-mcp',
    });
    const x86 = mcpToolSpec({ name: 'gitea', command: 'gitea-mcp', install: gitea }, 'x64')!;
    expect(x86.spec.binary).toMatchObject({ url: expect.stringContaining('_Linux_x86_64.tar.gz'), sha256: null });
    expect(nodeArch('arm64')).toBe('arm64');
    expect(() => nodeArch('riscv64')).toThrow(/arm64 and amd64/);
  });

  it('refuses http URLs, unverifiable assets and bad members', async () => {
    const { mcpToolSpec } = await import('./tools.js');
    const spec = (install: Record<string, unknown>) => () =>
      mcpToolSpec({ name: 'g', command: 'g', install: { ...gitea, ...install } as never }, 'arm64');
    expect(spec({ package: 'http://x/{version}/g' })).toThrow(/must be https/);
    expect(spec({ package: 'https://x/$(id)/g' })).toThrow(/must be https/);
    expect(spec({ sha256: undefined, checksums: undefined })).toThrow(/refusing an unverified binary/);
    expect(spec({ member: '../etc/passwd' })).toThrow(/invalid archive member/);
  });

  describe('the install script (curl with file:// URLs on the host)', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'vibem-binary-'));
      await mkdir(join(dir, 'src'));
      await writeFile(join(dir, 'src', 'tool'), '#!/bin/sh\necho tool 1.0.0\n');
      execFileSync('tar', ['-czf', join(dir, 'tool_1.0.0.tar.gz'), '-C', join(dir, 'src'), 'tool']);
    });
    afterEach(() => rm(dir, { recursive: true, force: true }));

    const install = async (env: Record<string, string>) => {
      const { BINARY_INSTALL_SCRIPT } = await import('./tools.js');
      return execFileSync('sh', ['-euc', BINARY_INSTALL_SCRIPT], {
        env: {
          PATH: process.env.PATH,
          TOOL_DIR: join(dir, 'out'),
          TOOL_BIN: 'tool',
          ASSET_URL: `file://${join(dir, 'tool_1.0.0.tar.gz')}`,
          ASSET_MEMBER: 'tool',
          ...env,
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    };
    const digest = () =>
      createHash('sha256')
        .update(readFileSync(join(dir, 'tool_1.0.0.tar.gz')))
        .digest('hex');

    it('installs bin/<command> when the sha256 or the checksums file matches', async () => {
      await install({ ASSET_SHA256: digest() });
      expect(execFileSync(join(dir, 'out', 'bin', 'tool'), { encoding: 'utf8' })).toBe('tool 1.0.0\n');
      await rm(join(dir, 'out'), { recursive: true });
      await writeFile(join(dir, 'sums.txt'), `${'0'.repeat(64)}  other.tar.gz\n${digest()}  tool_1.0.0.tar.gz\n`);
      await install({ ASSET_SUMS: `file://${join(dir, 'sums.txt')}` });
      expect((await stat(join(dir, 'out', 'bin', 'tool'))).mode & 0o111).toBeTruthy();
    });

    it('a checksum mismatch, an unlisted asset or a missing member fails the install', async () => {
      await expect(install({ ASSET_SHA256: 'b'.repeat(64) })).rejects.toThrow(/checksum mismatch/);
      await writeFile(join(dir, 'sums.txt'), `${'c'.repeat(64)}  tool_1.0.0.tar.gz\n`);
      await expect(install({ ASSET_SUMS: `file://${join(dir, 'sums.txt')}` })).rejects.toThrow(/checksum mismatch/);
      await writeFile(join(dir, 'sums.txt'), `${digest()}  other.tar.gz\n`);
      await expect(install({ ASSET_SUMS: `file://${join(dir, 'sums.txt')}` })).rejects.toThrow(/is not listed/);
      await expect(install({ ASSET_SHA256: digest(), ASSET_MEMBER: 'nope' })).rejects.toThrow();
    });
  });

  it('ToolManager hands the asset to the installer (kind binary) and checks bin/<command> exists', async () => {
    const calls: { pkg: string; opts: unknown }[] = [];
    const tmpRoot = await mkdtemp(join(tmpdir(), 'vibem-binary-tm-'));
    const dataDir = new NodeDataDir(tmpRoot);
    await dataDir.init();
    const tm = new ToolManager({
      dataDir,
      registry: { latest: () => Promise.reject(new Error('no registry for binaries')) },
      installer: {
        install: async (pkg, _version, dir, opts) => {
          calls.push({ pkg, opts });
          await mkdir(join(dir, 'bin'), { recursive: true });
          await writeFile(join(dir, 'bin', 'gitea-mcp'), '');
        },
        smoke: () => Promise.reject(new Error('not used')),
      },
    });
    const r = await tm.ensureMcp({ name: 'gitea', command: 'gitea-mcp', install: gitea });
    expect(r).toEqual({ tool: 'mcp-gitea', version: '1.13.0', installed: true });
    expect(calls[0]!.opts).toMatchObject({ kind: 'binary', bin: 'gitea-mcp', binary: { member: 'gitea-mcp' } });
    expect(calls[0]!.pkg).toMatch(/^https:\/\/gitea\.com\/.*1\.13\.0/);
    await rm(tmpRoot, { recursive: true, force: true });
  });
});

describe('MCP servers installed on nodes (task 257)', () => {
  const server = (install: Record<string, string> | null, command: string | null = 'context7-mcp') => ({
    name: 'context7',
    command,
    install: install as never,
  });

  it('maps npx to npm and uvx/pip to uv; refuses unsupported kinds, unpinned versions and command paths', async () => {
    const { mcpToolSpec } = await import('./tools.js');
    expect(mcpToolSpec(server({ kind: 'npx', package: '@upstash/context7-mcp', version: '4.8.0' }))).toMatchObject({
      tool: 'mcp-context7',
      version: '4.8.0',
      spec: { package: '@upstash/context7-mcp', bin: 'context7-mcp', kind: 'npm', smoke: 'exists' },
    });
    expect(mcpToolSpec(server({ kind: 'uvx', package: 'mcp-server-fetch', version: '2026.11.18' }))?.spec.kind).toBe(
      'uv',
    );
    expect(mcpToolSpec(server({ kind: 'preinstalled' }))).toBeNull();
    expect(mcpToolSpec(server(null))).toBeNull();
    expect(() => mcpToolSpec(server({ kind: 'docker', package: 'img', version: '1.0.0' }))).toThrow(
      /docker installs are not supported/,
    );
    expect(() => mcpToolSpec(server({ kind: 'npx', package: 'p', version: 'latest' }))).toThrow(/not an exact version/);
    expect(() => mcpToolSpec(server({ kind: 'npx', package: 'p' }))).toThrow(/pinned version/);
    expect(() => mcpToolSpec(server({ kind: 'npx', package: 'p', version: '1.0.0' }, '/usr/bin/x'))).toThrow(
      /bin name, not a path/,
    );
  });

  it('ensureMcp installs the pinned version once, makes it current and checks that the bin exists', async () => {
    const calls: { pkg: string; version: string; opts: unknown }[] = [];
    let writeBin = true;
    const installer: ToolInstaller = {
      async install(pkg, version, dir, opts) {
        calls.push({ pkg, version, opts });
        await mkdir(join(dir, 'bin'), { recursive: true });
        if (writeBin) await writeFile(join(dir, 'bin', 'mcp-server-fetch'), '');
      },
      smoke: () => Promise.reject(new Error('MCP servers have no --version smoke')),
    };
    const tools = new ToolManager({
      dataDir: data,
      registry: { latest: () => Promise.reject(new Error('no')) },
      installer,
    });
    const fetchServer = {
      name: 'fetch',
      command: 'mcp-server-fetch',
      install: { kind: 'uvx', package: 'mcp-server-fetch', version: '2026.11.18' },
    };
    expect(await tools.ensureMcp(fetchServer)).toEqual({ tool: 'mcp-fetch', version: '2026.11.18', installed: true });
    expect(await tools.ensureMcp(fetchServer)).toEqual({ tool: 'mcp-fetch', version: '2026.11.18', installed: false });
    expect(calls).toEqual([
      {
        pkg: 'mcp-server-fetch',
        version: '2026.11.18',
        opts: { kind: 'uv', sessionDir: '/vibem/tools/mcp-fetch/2026.11.18' },
      },
    ]);
    expect(await data.currentTool('mcp-fetch')).toBe('2026.11.18');
    expect(
      await tools.ensureMcp({ name: 'gitea', command: 'gitea-mcp', install: { kind: 'preinstalled' } }),
    ).toBeNull();

    // A new pinned version becomes current; an install without the bin fails and leaves nothing behind.
    writeBin = false;
    await expect(
      tools.ensureMcp({ ...fetchServer, install: { ...fetchServer.install, version: '2026.12.1' } }),
    ).rejects.toMatchObject({ code: 'smoke_failed' });
    expect(await exists(join(tmp, 'node', 'tools', 'mcp-fetch', '2026.12.1'))).toBe(false);
    expect(await data.currentTool('mcp-fetch')).toBe('2026.11.18');
  });

  it('the container installer installs uv tools with the dir mounted at its session path', async () => {
    const { FakeRuntime } = await import('@vibem/shared/testing');
    const runtime = new FakeRuntime();
    runtime.script({ output: [], exitCode: 0 });
    const { containerToolInstaller } = await import('./tools.js');
    await containerToolInstaller({ runtime, image: 'img' }).install(
      'mcp-server-fetch',
      '2026.11.18',
      '/d/tools/mcp-fetch/2026.11.18',
      { kind: 'uv', sessionDir: '/vibem/tools/mcp-fetch/2026.11.18' },
    );
    const started = runtime.started[0]!;
    expect(started.mounts).toEqual([
      { source: '/d/tools/mcp-fetch/2026.11.18', target: '/vibem/tools/mcp-fetch/2026.11.18', readonly: false },
    ]);
    expect(started.env).toMatchObject({
      TOOL_DIR: '/vibem/tools/mcp-fetch/2026.11.18',
      TOOL_PKG: 'mcp-server-fetch==2026.11.18',
    });
    expect(started.argv[2]).toMatch(/uv tool install --python 3\.12 "\$TOOL_PKG"/);
    expect(started.argv[2]).toMatch(/UV_TOOL_BIN_DIR="\$TOOL_DIR\/bin"/);
  });
});
