/**
 * Darwin tool sets (task VM-2169): a macOS node's host runs get darwin builds, installed natively into
 * `tools-darwin-<arch>/`, while container runs keep the Linux `tools/`.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { darwinSessionPath, DEFAULT_SESSION_PATH, hostToolPlatform, NodeDataDir, toolsSubdir } from './data-dir.js';
import { DARWIN_PATH } from './host/darwin.js';
import {
  mcpToolSpec,
  nativeToolInstaller,
  ToolManager,
  ToolSets,
  type NativeExec,
  type ToolInstaller,
} from './tools.js';

let tmp: string;
let data: NodeDataDir;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-tools-darwin-'));
  data = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
  await data.init();
});
afterEach(() => rm(tmp, { recursive: true, force: true }));

const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

/** Fake installer: `bin/VERSION` holds the version; records the dirs it installed into. */
function fakeInstaller(tag: string) {
  const dirs: string[] = [];
  const installer: ToolInstaller = {
    async install(_pkg, version, dir) {
      dirs.push(dir);
      await mkdir(join(dir, 'bin'), { recursive: true });
      await writeFile(join(dir, 'bin', 'VERSION'), version);
    },
    async smoke(dir) {
      return `${await readFile(join(dir, 'bin', 'VERSION'), 'utf8')} (${tag})`;
    },
  };
  return { installer, dirs };
}

describe('tool platforms', () => {
  it('maps a machine to its host tool set and the set to its data-dir subdirectory', () => {
    expect(hostToolPlatform('linux', 'arm64')).toBe('linux');
    expect(hostToolPlatform('darwin', 'arm64')).toBe('darwin-arm64');
    expect(hostToolPlatform('darwin', 'x64')).toBe('darwin-amd64');
    expect(() => hostToolPlatform('darwin', 'ia32')).toThrow(/no darwin tool set/);
    expect(toolsSubdir()).toBe('tools');
    expect(toolsSubdir('linux')).toBe('tools');
    expect(toolsSubdir('darwin-arm64')).toBe('tools-darwin-arm64');
    expect(data.toolsPath('darwin-amd64')).toBe(join(data.root, 'tools-darwin-amd64'));
  });

  it("the darwin session PATH is the macOS host runtime's with the node's Node.js first", () => {
    expect(darwinSessionPath('/opt/vibemachine/node/bin')).toBe(`/opt/vibemachine/node/bin:${DARWIN_PATH}`);
  });
});

describe('ToolManager with a darwin tool set', () => {
  it('ensureCurrent/ensure/update install into tools-darwin-<arch>/ and leave the Linux tools alone', async () => {
    const linux = fakeInstaller('linux');
    const darwin = fakeInstaller('darwin');
    const registry = { latest: () => Promise.resolve('2.0.0') };
    const linuxTools = new ToolManager({ dataDir: data, registry, installer: linux.installer });
    const macTools = new ToolManager({
      dataDir: data,
      platform: 'darwin-arm64',
      registry,
      installer: darwin.installer,
    });
    expect(linuxTools.platform).toBe('linux');
    expect(macTools.platform).toBe('darwin-arm64');

    await linuxTools.ensureCurrent('claude');
    expect(await macTools.ensureCurrent('claude')).toBe('2.0.0'); // the Linux install does not count here
    expect(darwin.dirs).toEqual([join(data.root, 'tools-darwin-arm64', 'claude', '2.0.0')]);
    expect(linux.dirs).toEqual([join(data.root, 'tools', 'claude', '2.0.0')]);
    expect(await data.currentTool('claude', 'darwin-arm64')).toBe('2.0.0');
    expect(await macTools.ensure('codex', '1.0.0')).toBe(true);
    expect(await data.currentTool('codex', 'darwin-arm64')).toBeUndefined(); // a pin does not move current
    expect(await data.currentTool('codex')).toBeUndefined();

    const change = await macTools.update('claude', '2.1.0');
    expect(change).toMatchObject({ previous: '2.0.0', current: '2.1.0', action: 'installed', smoke: '2.1.0 (darwin)' });
    expect(await data.currentTool('claude')).toBe('2.0.0'); // the Linux current stays
    expect((await macTools.list()).find((t) => t.name === 'claude')).toMatchObject({
      current: '2.1.0',
      versions: ['2.0.0', '2.1.0'],
    });
    expect((await linuxTools.list()).find((t) => t.name === 'claude')).toMatchObject({
      current: '2.0.0',
      versions: ['2.0.0'],
    });
    await macTools.rollback('claude');
    expect(await data.currentTool('claude', 'darwin-arm64')).toBe('2.0.0');
  });

  it('prunes old versions only in its own set', async () => {
    const darwin = fakeInstaller('darwin');
    const linux = fakeInstaller('linux');
    const registry = { latest: () => Promise.resolve('1.0.0') };
    const linuxTools = new ToolManager({ dataDir: data, registry, installer: linux.installer, keepPrevious: 0 });
    const macTools = new ToolManager({
      dataDir: data,
      platform: 'darwin-amd64',
      registry,
      installer: darwin.installer,
      keepPrevious: 0,
    });
    for (const v of ['1.0.0', '1.1.0']) await linuxTools.update('codex', v);
    for (const v of ['1.0.0', '1.1.0', '1.2.0']) await macTools.update('codex', v);
    // 1.0.0 of the darwin set goes (neither current nor the previous one); the Linux 1.0.0 stays.
    expect(await exists(join(data.root, 'tools-darwin-amd64', 'codex', '1.0.0'))).toBe(false);
    expect(await exists(join(data.root, 'tools', 'codex', '1.0.0'))).toBe(true);
  });

  it('sessionData mounts the darwin set at /vibem/tools with macOS system paths; Linux sessions are unchanged', async () => {
    const darwin = fakeInstaller('darwin');
    const macTools = new ToolManager({
      dataDir: data,
      platform: 'darwin-arm64',
      registry: { latest: () => Promise.resolve('3.0.0') },
      installer: darwin.installer,
    });
    await macTools.ensureCurrent('codex');
    const mac = await data.sessionData({ toolPlatform: 'darwin-arm64' });
    expect(mac.mounts[0]).toEqual({
      source: join(data.root, 'tools-darwin-arm64'),
      target: '/vibem/tools',
      readonly: true,
    });
    expect(mac.tools).toEqual({ codex: '3.0.0' });
    expect(mac.env.PATH).toContain('/vibem/tools/codex/3.0.0/bin:');
    expect(mac.env.PATH!.endsWith(darwinSessionPath())).toBe(true);
    const linux = await data.sessionData({});
    expect(linux.mounts[0]).toEqual({ source: data.path('tools'), target: '/vibem/tools', readonly: true });
    expect(linux.tools).toEqual({});
    expect(linux.env.PATH!.endsWith(`:${DEFAULT_SESSION_PATH}`)).toBe(true);
    // A darwin set no tool was installed into yet is created empty, so the mount source exists.
    const fresh = await data.sessionData({ toolPlatform: 'darwin-amd64' });
    expect(await exists(fresh.mounts[0]!.source)).toBe(true);
  });
});

describe('binary MCP assets for darwin', () => {
  const install = {
    kind: 'binary',
    package: 'https://example.com/tool/v{version}/tool_{os}_{arch}.tar.gz',
    version: '1.0.0',
    os: { linux: 'Linux', darwin: 'Darwin' },
    arch: { arm64: 'arm64', amd64: 'x86_64' },
    sha256: { arm64: 'a'.repeat(64), 'darwin-arm64': 'b'.repeat(64) },
  };
  const server = (i: Record<string, unknown>) => ({ name: 'tool', command: 'tool', install: i as never });

  it('fills {os} and takes the darwin-<arch> digest; the Linux asset keeps its own', () => {
    const mac = mcpToolSpec(server(install), 'arm64', 'darwin-arm64')!;
    expect(mac.spec.binary).toMatchObject({
      url: 'https://example.com/tool/v1.0.0/tool_Darwin_arm64.tar.gz',
      sha256: 'b'.repeat(64),
    });
    const lin = mcpToolSpec(server(install), 'arm64')!;
    expect(lin.spec.binary).toMatchObject({
      url: 'https://example.com/tool/v1.0.0/tool_Linux_arm64.tar.gz',
      sha256: 'a'.repeat(64),
    });
    // Without an os map {os} is the plain name.
    const plain = mcpToolSpec(
      server({ ...install, os: undefined, sha256: { 'darwin-amd64': 'c'.repeat(64) } }),
      'x64',
      'darwin-amd64',
    )!;
    expect(plain.spec.binary).toMatchObject({ url: 'https://example.com/tool/v1.0.0/tool_darwin_x86_64.tar.gz' });
  });

  it('refuses a Linux-only asset (no {os}) and a darwin asset without its own digest', () => {
    expect(() =>
      mcpToolSpec(
        server({ ...install, package: 'https://example.com/tool_Linux_{arch}.tar.gz' }),
        'arm64',
        'darwin-arm64',
      ),
    ).toThrow(/no darwin asset/);
    expect(() => mcpToolSpec(server(install), 'x64', 'darwin-amd64')).toThrow(
      /no sha256 for darwin-amd64 and no checksums URL/,
    );
  });

  it('ToolManager.ensureMcp of a darwin set resolves the darwin asset', async () => {
    const seen: string[] = [];
    const macTools = new ToolManager({
      dataDir: data,
      platform: process.arch === 'x64' ? 'darwin-amd64' : 'darwin-arm64',
      registry: { latest: () => Promise.reject(new Error('unused')) },
      installer: {
        install: async (pkg, _v, dir) => {
          seen.push(pkg);
          await mkdir(join(dir, 'bin'), { recursive: true });
          await writeFile(join(dir, 'bin', 'tool'), '');
        },
        smoke: () => Promise.reject(new Error('unused')),
      },
    });
    const digests = { arm64: 'a'.repeat(64), 'darwin-arm64': 'b'.repeat(64), 'darwin-amd64': 'c'.repeat(64) };
    await macTools.ensureMcp(server({ ...install, sha256: digests }));
    expect(seen[0]).toMatch(/tool_Darwin_(arm64|x86_64)\.tar\.gz$/);
    expect(await exists(join(data.toolsPath(macTools.platform), 'mcp-tool', '1.0.0', 'bin', 'tool'))).toBe(true);
    expect(await exists(join(data.path('tools'), 'mcp-tool'))).toBe(false);
  });
});

describe('nativeToolInstaller', () => {
  let bin: string;
  beforeEach(async () => {
    // A stand-in npm: `node npm-cli.js install -g --prefix <dir> … <pkg>@<version>` writes bin/<name> printing the version.
    bin = join(tmp, 'node', 'bin');
    await mkdir(join(tmp, 'node', 'lib', 'node_modules', 'npm', 'bin'), { recursive: true });
    await mkdir(bin, { recursive: true });
    await writeFile(
      join(tmp, 'node', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        'const a = process.argv.slice(2);',
        "const prefix = a[a.indexOf('--prefix') + 1];",
        'const spec = a[a.length - 1];',
        "const at = spec.lastIndexOf('@');",
        "const name = spec.slice(0, at).split('/').pop();",
        'const version = spec.slice(at + 1);',
        "if (version === '6.6.6') { console.error('npm ERR! 404'); process.exit(1); }",
        "fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });",
        'const exe = path.join(prefix, "bin", name);',
        'fs.writeFileSync(exe, `#!/usr/bin/env node\\nconsole.log("${version} (" + process.env.HOME.length + ")")\\n`);',
        'fs.chmodSync(exe, 0o755);',
        'fs.writeFileSync(path.join(prefix, "env.json"), JSON.stringify({ home: process.env.HOME, cache: process.env.npm_config_cache, path: process.env.PATH }));',
      ].join('\n'),
    );
  });

  const installer = (extra: Parameters<typeof nativeToolInstaller>[0] = {}) =>
    nativeToolInstaller({ node: join(bin, 'node'), tmpDir: tmp, ...extra });

  it('installs an npm package with npm of the node Node.js and smoke-tests it (node first on PATH)', async () => {
    // The node binary of the stand-in layout: this test process's own.
    execFileSync('ln', ['-s', process.execPath, join(bin, 'node')]);
    const dir = await data.toolVersionDir('claude', '1.2.3', 'darwin-arm64');
    const native = installer();
    await native.install('@anthropic-ai/claude-code', '1.2.3', dir);
    const env = JSON.parse(await readFile(join(dir, 'env.json'), 'utf8')) as Record<string, string>;
    expect(env.path!.startsWith(`${bin}:`)).toBe(true);
    expect(env.cache).toBe(join(env.home!, '.npm'));
    expect(dirname(env.home!)).toBe(tmp);
    expect(await exists(env.home!)).toBe(false); // the per-install HOME is removed
    expect(await native.smoke(dir, 'claude-code')).toMatch(/^1\.2\.3 \(/);
    await expect(native.install('x', '6.6.6', await data.toolVersionDir('x', '6.6.6', 'darwin-arm64'))).rejects.toThrow(
      /exit 1: .*npm ERR! 404/,
    );
  });

  it('runs a post-install step with $TOOL_DIR and refuses without npm next to node', async () => {
    execFileSync('ln', ['-s', process.execPath, join(bin, 'node')]);
    const dir = await data.toolVersionDir('playwright', '1.0.0', 'darwin-arm64');
    await installer().install('playwright', '1.0.0', dir, { postInstall: 'echo done > "$TOOL_DIR/post"' });
    expect(await readFile(join(dir, 'post'), 'utf8')).toBe('done\n');
    const none = nativeToolInstaller({ node: '/nowhere/bin/node' });
    await expect(none.install('playwright', '1.0.0', dir)).rejects.toThrow(/no npm next to this node's Node\.js/);
  });

  it('installs a release binary: verified in-process, extracted with tar, bin/<command>', async () => {
    const src = join(tmp, 'src');
    await mkdir(src);
    await writeFile(join(src, 'tool'), '#!/bin/sh\necho tool 1.0.0\n');
    await chmod(join(src, 'tool'), 0o755);
    const archive = join(tmp, 'tool_1.0.0.tar.gz');
    execFileSync('tar', ['-czf', archive, '-C', src, 'tool']);
    const body = readFileSync(archive);
    const digest = createHash('sha256').update(body).digest('hex');
    const files: Record<string, Buffer | string> = {
      'https://example.com/tool_1.0.0.tar.gz': body,
      'https://example.com/sums.txt': `${'0'.repeat(64)}  other\n${digest}  tool_1.0.0.tar.gz\n`,
      'https://example.com/bad-sums.txt': `${'0'.repeat(64)}  tool_1.0.0.tar.gz\n`,
    };
    const f = ((url: string) =>
      Promise.resolve(
        url in files ? new Response(files[url]) : new Response('missing', { status: 404 }),
      )) as unknown as typeof fetch;
    const native = installer({ fetch: f });
    const asset = (o: { sha256?: string | null; sums?: string | null; member?: string }) => ({
      url: 'https://example.com/tool_1.0.0.tar.gz',
      sha256: o.sha256 ?? null,
      checksumsUrl: o.sums ?? null,
      member: o.member ?? 'tool',
    });
    const dir = join(tmp, 'out');
    await native.install('x', '1.0.0', dir, { kind: 'binary', bin: 'tool', binary: asset({ sha256: digest }) });
    expect(execFileSync(join(dir, 'bin', 'tool'), { encoding: 'utf8' })).toBe('tool 1.0.0\n');
    await native.install('x', '1.0.0', join(tmp, 'out2'), {
      kind: 'binary',
      bin: 'tool',
      binary: asset({ sums: 'https://example.com/sums.txt' }),
    });
    expect((await stat(join(tmp, 'out2', 'bin', 'tool'))).mode & 0o111).toBeTruthy();
    const fails = (binary: ReturnType<typeof asset>) =>
      native.install('x', '1.0.0', join(tmp, 'out3'), { kind: 'binary', bin: 'tool', binary });
    await expect(fails(asset({ sha256: 'b'.repeat(64) }))).rejects.toThrow(/checksum mismatch/);
    await expect(fails(asset({ sums: 'https://example.com/bad-sums.txt' }))).rejects.toThrow(/checksum mismatch/);
    await expect(fails(asset({ sums: 'https://example.com/none.txt' }))).rejects.toThrow(/HTTP 404/);
    await expect(fails(asset({ sha256: digest, member: 'nope' }))).rejects.toThrow();
  });

  it('a uv install says what is missing when the node has no uv', async () => {
    const dir = join(tmp, 'uv-out');
    await expect(
      installer({ uv: '/nowhere/uv' }).install('mcp-server-fetch', '1.0.0', dir, { kind: 'uv' }),
    ).rejects.toThrow(/uv is not installed on this node/);
  });

  it('kills a command that outlives its timeout (its whole process group)', async () => {
    const exec: NativeExec = (await import('./tools.js')).nativeExec;
    const started = Date.now();
    const r = await exec(['/bin/sh', '-c', 'sleep 30 & sleep 30'], { env: {}, cwd: tmp, timeoutMs: 200 });
    expect(r.code).toBeNull();
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('ToolSets: the node channel over the Linux and darwin sets (VM-2172)', () => {
  /** Installer of one set; `failing` versions fail to install (`*` = every one, e.g. no Docker on the Mac). */
  function setInstaller(failing: string[] = []) {
    const dirs: string[] = [];
    const installer: ToolInstaller = {
      async install(_pkg, version, dir) {
        if (failing.includes('*') || failing.includes(version)) throw new Error(`cannot install ${version}`);
        dirs.push(dir);
        await mkdir(join(dir, 'bin'), { recursive: true });
        await writeFile(join(dir, 'bin', 'VERSION'), version);
        await writeFile(join(dir, 'bin', 'tool'), '');
      },
      async smoke(dir) {
        return readFile(join(dir, 'bin', 'VERSION'), 'utf8');
      },
    };
    return { installer, dirs };
  }
  const make = (linuxFailing: string[] = [], darwinFailing: string[] = []) => {
    const registry = { latest: () => Promise.resolve('3.0.0') };
    const linux = new ToolManager({ dataDir: data, registry, installer: setInstaller(linuxFailing).installer });
    const darwin = new ToolManager({
      dataDir: data,
      platform: 'darwin-arm64',
      registry,
      installer: setInstaller(darwinFailing).installer,
    });
    const logs: string[] = [];
    return { linux, darwin, sets: new ToolSets([linux, darwin], (m) => logs.push(m)), logs };
  };

  it('lists each tool once: the oldest current of the sets, every version, and the sets that have it', async () => {
    const { linux, darwin, sets } = make();
    await linux.update('claude', '2.1.0');
    await darwin.update('claude', '2.0.0');
    const list = await sets.list();
    expect(list.find((t) => t.name === 'claude')).toEqual({
      name: 'claude',
      package: '@anthropic-ai/claude-code',
      current: '2.0.0',
      versions: ['2.0.0', '2.1.0'],
      sets: [
        { platform: 'linux', current: '2.1.0', versions: ['2.1.0'] },
        { platform: 'darwin-arm64', current: '2.0.0', versions: ['2.0.0'] },
      ],
    });
    expect(list.find((t) => t.name === 'codex')).toMatchObject({ current: null, versions: [], sets: [] });
  });

  it('update: every set that has the tool; a fresh install where it can; a holding set that fails throws', async () => {
    const m = make();
    await m.linux.update('claude', '2.0.0');
    // Only the Linux set has claude: only it updates.
    const one = await m.sets.update('claude', '2.1.0');
    expect(one).toMatchObject({ previous: '2.0.0', current: '2.1.0', action: 'installed' });
    expect(one.sets.map((s) => s.platform)).toEqual(['linux']);
    expect(await data.currentTool('claude', 'darwin-arm64')).toBeUndefined();
    await m.darwin.update('claude', '1.0.0');
    // Both have it now: both move to the registry's latest; previous is the oldest one.
    const both = await m.sets.update('claude');
    expect(both).toMatchObject({ previous: '1.0.0', current: '3.0.0', action: 'installed' });
    expect(await data.currentTool('claude')).toBe('3.0.0');
    expect(await data.currentTool('claude', 'darwin-arm64')).toBe('3.0.0');

    // A Mac without Docker: the Linux install of a new tool fails, the darwin one counts.
    const mac = make(['*']);
    const fresh = await mac.sets.update('codex', '1.0.0');
    expect(fresh).toMatchObject({ current: '1.0.0', action: 'installed' });
    expect(fresh.sets).toEqual([
      { platform: 'linux', error: expect.stringContaining('cannot install 1.0.0') },
      { platform: 'darwin-arm64', change: expect.objectContaining({ current: '1.0.0' }) },
    ]);
    expect(mac.logs.join('\n')).toMatch(/codex: update on linux failed/);
    // Nowhere installable: the error of the first set.
    await expect(make(['*'], ['*']).sets.update('lighthouse', '1.0.0')).rejects.toMatchObject({
      code: 'install_failed',
    });

    // A set that had the tool and failed fails the call, naming it and what the others did.
    const lagging = make([], ['4.0.0']);
    await lagging.linux.update('axe', '1.0.0');
    await lagging.darwin.update('axe', '1.0.0');
    await expect(lagging.sets.update('axe', '4.0.0')).rejects.toThrow(
      /update of axe failed on darwin-arm64: .*cannot install 4\.0\.0 \(linux: 4\.0\.0\)/,
    );
    expect(await data.currentTool('axe')).toBe('4.0.0');
    expect(await data.currentTool('axe', 'darwin-arm64')).toBe('1.0.0');
  });

  it('rollback: the sets that have the tool; a set without the version is skipped', async () => {
    const m = make();
    for (const v of ['1.0.0', '2.0.0']) await m.linux.update('codex', v);
    for (const v of ['1.5.0', '2.0.0']) await m.darwin.update('codex', v);
    const back = await m.sets.rollback('codex');
    expect(back).toMatchObject({ previous: '2.0.0', action: 'switched' });
    expect(await data.currentTool('codex')).toBe('1.0.0');
    expect(await data.currentTool('codex', 'darwin-arm64')).toBe('1.5.0');
    await m.sets.rollback('codex', '2.0.0');
    const only = await m.sets.rollback('codex', '1.5.0'); // the darwin set has it, the Linux one does not
    expect(only.sets).toEqual([
      { platform: 'linux', error: expect.stringContaining('1.5.0 is not installed') },
      { platform: 'darwin-arm64', change: expect.objectContaining({ current: '1.5.0' }) },
    ]);
    await expect(m.sets.rollback('axe')).rejects.toMatchObject({ code: 'not_installed' });
  });

  it('ensureMcp installs in every set where it can; a Linux-only binary stays out of the darwin set', async () => {
    const m = make();
    const npx = { name: 'ctx', command: 'tool', install: { kind: 'npx', package: 'ctx-mcp', version: '1.0.0' } };
    expect(await m.sets.ensureMcp(npx)).toEqual({ tool: 'mcp-ctx', version: '1.0.0', installed: true });
    expect(await data.currentTool('mcp-ctx')).toBe('1.0.0');
    expect(await data.currentTool('mcp-ctx', 'darwin-arm64')).toBe('1.0.0');
    expect(await m.sets.ensureMcp(npx)).toMatchObject({ installed: false });
    const linuxOnly = {
      name: 'gl',
      command: 'tool',
      install: {
        kind: 'binary',
        package: 'https://example.com/gl_Linux_{arch}',
        version: '1.0.0',
        checksums: 'https://example.com/s',
      },
    };
    expect(await m.sets.ensureMcp(linuxOnly)).toMatchObject({ tool: 'mcp-gl', installed: true });
    expect(await data.currentTool('mcp-gl', 'darwin-arm64')).toBeUndefined();
    expect(m.logs.join('\n')).toMatch(/MCP gl: the darwin-arm64 install failed: .*no darwin asset/);
    expect(await m.sets.ensureMcp({ name: 'remote', command: null, install: null })).toBeNull();
  });
});
