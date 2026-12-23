// VM-2222 (core bug hunt 2026-12-22): a node agent that restarts while it installs a tool leaves a half-filled version
// directory (the next process removes the installing container, runtime.ts reapOrphans). Every version directory counts
// as installed, so a project's pinned CLI and an updated MCP server are used as they are by every run on that node, and
// an update to that version fails its smoke test for ever. Nothing installs it again.
// Expected (tasks 211, 257, 280): "Makes sure `version` is installed"; a cut-off install is done again, like a failed one.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeDataDir } from '../../../../packages/node/src/data-dir.js';
import { ToolManager, type ToolInstaller } from '../../../../packages/node/src/tools.js';

let tmp: string;
let data: NodeDataDir;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-hunt-tools-'));
  data = new NodeDataDir(join(tmp, 'node'), { homes: [join(tmp, 'home')] });
  await data.init();
});
afterEach(() => rm(tmp, { recursive: true, force: true }));

/** One node process. `cut` = how its install of 2.2.0 ends: not at all (the process dies) or with an error. */
function nodeProcess(cut?: 'dies' | 'fails') {
  let unpacking!: () => void;
  const started = new Promise<void>((r) => (unpacking = r));
  const installer: ToolInstaller = {
    async install(_pkg, version, dir) {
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
  return { started, tools: new ToolManager({ dataDir: data, registry: { latest: async () => '2.1.0' }, installer }) };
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

describe.each(ways)('VM-2222 %s, its install was cut off', (_name, tool, install) => {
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
