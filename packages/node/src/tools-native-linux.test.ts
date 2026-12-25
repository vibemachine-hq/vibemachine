/** Tools of a Linux node without Docker (task VM-2711): installed natively into the common `tools/`. */
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SESSION_PATH, NodeDataDir } from './data-dir.js';
import { dockerAbsent, dockerOrNativeInstaller, nativeToolInstaller, type ToolInstaller } from './tools.js';

let tmp: string;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-tools-native-'));
});
afterEach(() => rm(tmp, { recursive: true, force: true }));

const failing = (code?: string) => () => Promise.reject(Object.assign(new Error('docker'), code ? { code } : {}));

describe('dockerAbsent', () => {
  it('is true only when no daemon can be reached, not for one that is slow or answers an error', async () => {
    for (const code of ['ENOENT', 'ECONNREFUSED', 'EACCES']) expect(await dockerAbsent(failing(code))).toBe(true);
    expect(await dockerAbsent(failing('ETIMEDOUT'))).toBe(false);
    expect(await dockerAbsent(failing())).toBe(false);
    expect(await dockerAbsent(() => Promise.resolve({}))).toBe(false);
  });
});

describe('dockerOrNativeInstaller', () => {
  it('asks on every install: native while Docker is away, a container once it is there', async () => {
    const used: string[] = [];
    const fake = (tag: string): ToolInstaller => ({
      install: (_pkg, version) => Promise.resolve(void used.push(`${tag} ${version}`)),
      smoke: () => Promise.resolve(tag),
    });
    let absent = true;
    const installer = dockerOrNativeInstaller({
      absent: () => Promise.resolve(absent),
      container: fake('container'),
      native: fake('native'),
    });
    await installer.install('x', '1.0.0', tmp);
    expect(await installer.smoke(tmp, 'x')).toBe('native');
    absent = false;
    await installer.install('x', '2.0.0', tmp);
    expect(await installer.smoke(tmp, 'x')).toBe('container');
    expect(used).toEqual(['native 1.0.0', 'container 2.0.0']);
  });
});

describe('nativeToolInstaller on Linux', () => {
  it('a uv install names the session path in its scripts and links, binary files stay as they are', async () => {
    const dir = join(tmp, 'tools', 'mcp-x', '1.0.0');
    const uv = join(tmp, 'uv');
    // A stand-in uv: a venv script with an absolute interpreter, an absolute bin link and a binary with the path in it.
    await writeFile(
      uv,
      [
        '#!/bin/sh',
        'mkdir -p "$UV_TOOL_DIR/x/bin" "$UV_TOOL_BIN_DIR"',
        'printf "#!%s/x/bin/python\\nprint(\\"é\\")\\n" "$UV_TOOL_DIR" > "$UV_TOOL_DIR/x/bin/x"',
        'printf "%s\\0" "$UV_TOOL_DIR" > "$UV_TOOL_DIR/x/lib.so"',
        'chmod 755 "$UV_TOOL_DIR/x/bin/x"',
        'ln -s "$UV_TOOL_DIR/x/bin/x" "$UV_TOOL_BIN_DIR/x"',
        'ln -s /usr/bin/env "$UV_TOOL_BIN_DIR/outside"',
      ].join('\n'),
    );
    await chmod(uv, 0o755);
    await mkdir(dir, { recursive: true });
    const session = '/vibem/tools/mcp-x/1.0.0';
    const install = (sessionPaths: boolean) =>
      nativeToolInstaller({ uv, tmpDir: tmp, sessionPaths }).install('x', '1.0.0', dir, {
        kind: 'uv',
        sessionDir: session,
      });
    await install(true);
    expect(await readFile(join(dir, 'uv/x/bin/x'), 'utf8')).toBe(`#!${session}/uv/x/bin/python\nprint("é")\n`);
    expect(await readlink(join(dir, 'bin/x'))).toBe(`${session}/uv/x/bin/x`);
    expect(await readlink(join(dir, 'bin/outside'))).toBe('/usr/bin/env');
    expect(await readFile(join(dir, 'uv/x/lib.so'), 'utf8')).toBe(`${dir}/uv\0`);
    // macOS maps the session path to the real one, so its installs keep that.
    await rm(dir, { recursive: true });
    await mkdir(dir, { recursive: true });
    await install(false);
    expect(await readlink(join(dir, 'bin/x'))).toBe(`${dir}/uv/x/bin/x`);
  });

  it('says how to get uv and the system libraries of a browser', async () => {
    const bin = join(tmp, 'node', 'bin');
    const npm = join(tmp, 'node', 'lib', 'node_modules', 'npm', 'bin');
    await mkdir(bin, { recursive: true });
    await mkdir(npm, { recursive: true });
    await writeFile(join(npm, 'npm-cli.js'), '');
    await symlink(process.execPath, join(bin, 'node'));
    const dir = join(tmp, 'out');
    await mkdir(dir);
    const native = nativeToolInstaller({ node: join(bin, 'node'), uv: '/nowhere/uv', tmpDir: tmp, platform: 'linux' });
    await expect(native.install('x', '1.0.0', dir, { kind: 'uv' })).rejects.toThrow(/put the uv binary into/);
    // After a download's progress bars, longer than the part of the output an error shows.
    const missing =
      'printf "%0600d\\n" 0; echo "chrome: error while loading shared libraries: libnspr4.so: cannot open" >&2; exit 127';
    await expect(native.install('playwright', '1.64.1', dir, { postInstall: missing })).rejects.toThrow(
      `(libnspr4.so); install them as root with: env PATH="${bin}:$PATH" npm exec --yes -- playwright@1.64.1 install-deps`,
    );
    await expect(native.install('playwright', '1.64.1', dir, { postInstall: 'exit 3' })).rejects.toThrow(/^exit 3/);
  });
});

describe('sessionData of a Linux host run', () => {
  it("ends the PATH with the node's own Node.js; container sessions have the run image's", async () => {
    const data = new NodeDataDir(join(tmp, 'node-data'), { homes: [join(tmp, 'home')] });
    await data.init();
    const host = await data.sessionData({ host: true });
    expect(host.env.PATH!.endsWith(`:${DEFAULT_SESSION_PATH}:${dirname(process.execPath)}`)).toBe(true);
    // An npm tool finds a Node.js there on a machine that has none.
    const out = execFileSync('/usr/bin/env', ['node', '-p', '1+1'], {
      env: { PATH: host.env.PATH! },
      encoding: 'utf8',
    });
    expect(out.trim()).toBe('2');
    expect((await data.sessionData({})).env.PATH!.endsWith(`:${DEFAULT_SESSION_PATH}`)).toBe(true);
  });
});
