// A node that restarts while it installs a tool leaves a half-filled version directory (the next process removes the
// installing container). It must not count as installed: the next run or update installs it again (VM-2266).
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeDataDir } from './data-dir.js';
import { ToolManager, type ToolInstaller } from './tools.js';

let tmp: string;
let data: NodeDataDir;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-tools-cut-'));
  data = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
  await data.init();
});
afterEach(() => rm(tmp, { recursive: true, force: true }));

/** One node process. `cut` = how its install of 2.2.0 ends: not at all (the process dies) or with an error. */
function nodeProcess(cut?: 'dies' | 'fails', inUse: Record<string, string[]> = {}) {
  const installs: string[] = [];
  let unpacking!: () => void;
  const started = new Promise<void>((r) => (unpacking = r));
  const installer: ToolInstaller = {
    async install(_pkg, version, dir) {
      installs.push(version);
      // npm and uv unpack the packages first and link the commands last.
      await mkdir(join(dir, 'lib', 'node_modules', 'half'), { recursive: true });
      if (cut && version === '2.2.0') {
        unpacking();
        if (cut === 'fails') throw new Error('npm ERR! network');
        await new Promise(() => undefined);
      }
      await mkdir(join(dir, 'bin'), { recursive: true });
      for (const f of ['VERSION', 'mcp-server-fetch']) await writeFile(join(dir, 'bin', f), version);
    },
    smoke: (dir) => readFile(join(dir, 'bin', 'VERSION'), 'utf8'),
  };
  const registry = { latest: async () => '2.1.0' };
  return { started, installs, tools: new ToolManager({ dataDir: data, registry, installer, inUse: () => inUse }) };
}

/** What a session finds as the version of a tool. */
const found = (tool: string, version: string) =>
  readFile(join(data.path('tools'), tool, version, 'bin', 'VERSION'), 'utf8').catch(() => 'no such command');

const mcp = (version: string) => ({
  name: 'fetch',
  command: 'mcp-server-fetch',
  install: { kind: 'uvx', package: 'mcp-server-fetch', version },
});
type Tools = ToolManager;
const ways: [string, string, (t: Tools, version: string) => Promise<unknown>][] = [
  ["a project's pinned CLI at run start", 'claude', (t, v) => t.ensure('claude', v)],
  ['the new version of an MCP server at run start', 'mcp-fetch', (t, v) => t.ensureMcp(mcp(v) as never)],
  ['an update of the CLI', 'claude', (t, v) => t.update('claude', v)],
];

describe.each(ways)('%s, its install was cut off', (_name, tool, install) => {
  /** The node has 2.1.0; its install of 2.2.0 is cut off; then a run or an update asks a process for 2.2.0 again. */
  async function again(cut: 'dies' | 'fails') {
    const one = nodeProcess(cut);
    await one.tools.update('claude', '2.1.0');
    if (tool !== 'claude') await install(one.tools, '2.1.0');
    const cutOff = install(one.tools, '2.2.0').catch(() => 'failed');
    await one.started;
    if (cut === 'fails') expect(await cutOff).toBe('failed');
    const error = await install(nodeProcess().tools, '2.2.0').then(
      () => null,
      (err: Error) => err.message,
    );
    return { error, command: await found(tool, '2.2.0') };
  }

  it('control: an install that failed while the node process lived is done again', async () => {
    expect(await again('fails')).toEqual({ error: null, command: '2.2.0' });
  });

  it('is done again by the next node process', async () => {
    expect(await again('dies')).toEqual({ error: null, command: '2.2.0' });
  });
});

describe('unfinished and unmarked tool versions (VM-2266)', () => {
  const versions = async () => (await data.tools()).find((t) => t.name === 'claude')?.versions;
  const marks = async () => (await readdir(join(data.path('tools'), 'claude'))).filter((f) => f.startsWith('.')).sort();

  it('a cut-off version is not listed, no session or rollback takes it, and the next change removes it', async () => {
    const one = nodeProcess('dies');
    await one.tools.update('claude', '2.1.0');
    void one.tools.ensure('claude', '2.2.0');
    await one.started;
    expect(await versions()).toEqual(['2.1.0']);
    await expect(data.sessionData({ pins: { claude: '2.2.0' } })).rejects.toThrow(/2\.2\.0 is not installed/);
    const two = nodeProcess();
    await expect(two.tools.rollback('claude', '2.2.0')).rejects.toMatchObject({ code: 'not_installed' });
    await two.tools.update('claude', '2.3.0');
    expect((await readdir(join(data.path('tools'), 'claude'))).sort()).toEqual([
      '.2.1.0.installed',
      '.2.3.0.installed',
      '2.1.0',
      '2.3.0',
      'current',
    ]);
  });

  it('a pin cut off as the first version of a tool is not taken for installed either', async () => {
    const one = nodeProcess('dies');
    void one.tools.ensure('claude', '2.2.0');
    await one.started;
    await expect(data.sessionData({ pins: { claude: '2.2.0' } })).rejects.toThrow(/2\.2\.0 is not installed/);
    expect(await nodeProcess().tools.ensure('claude', '2.2.0')).toBe(true);
    expect(await found('claude', '2.2.0')).toBe('2.2.0');
  });

  it('a version from before the marks is kept when it works', async () => {
    const bin = join(await data.toolVersionDir('claude', '2.2.0'), 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'VERSION'), '2.2.0');
    const { tools, installs } = nodeProcess();
    expect(await tools.ensure('claude', '2.2.0')).toBe(false);
    expect(installs).toEqual([]);
    expect(await marks()).toEqual(['.2.2.0.installed']);
  });

  it('a broken one is installed again, but not under a live session', async () => {
    await mkdir(join(await data.toolVersionDir('claude', '2.2.0'), 'lib'));
    const used = nodeProcess(undefined, { claude: ['2.2.0'] });
    await expect(used.tools.ensure('claude', '2.2.0')).rejects.toMatchObject({ code: 'smoke_failed' });
    expect(used.installs).toEqual([]);
    expect(await nodeProcess().tools.ensure('claude', '2.2.0')).toBe(true);
    expect(await found('claude', '2.2.0')).toBe('2.2.0');
  });

  it('a current version that cannot be installed again leaves no dangling `current`', async () => {
    await data.toolVersionDir('claude', '2.2.0');
    await data.activateTool('claude', '2.2.0');
    await expect(nodeProcess('fails').tools.ensure('claude', '2.2.0')).rejects.toMatchObject({
      code: 'install_failed',
    });
    expect(await data.currentTool('claude')).toBeUndefined();
    expect(await nodeProcess().tools.ensureCurrent('claude')).toBe('2.1.0');
  });
});
