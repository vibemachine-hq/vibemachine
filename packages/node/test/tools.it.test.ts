// The container tool installer against real Docker and the npm registry (task 211):
//   VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/tools.it.test.ts
// Installs a small npm package with a bin (prettier) the way provider CLIs are installed — npm in a throwaway
// vibemachine-run:dev container as the node's uid into a host directory — then smoke-tests the bin.
import { mkdtemp, readlink, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DockerRuntime } from '../src/docker/runtime.js';
import { NodeDataDir } from '../src/data-dir.js';
import { containerToolInstaller, npmRegistry, ToolManager } from '../src/tools.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
let tmp: string | undefined;
afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

describe.skipIf(!enabled)('containerToolInstaller against Docker (task 211)', () => {
  it('installs an npm package into the prefix as the node uid and runs its bin', { timeout: 300_000 }, async () => {
    tmp = await mkdtemp(join(tmpdir(), 'vibem-tools-it-'));
    const dir = join(tmp, 'tools', 'prettier', '3.3.3');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(dir, { recursive: true });
    const installer = containerToolInstaller({
      runtime: new DockerRuntime(),
      image: 'vibemachine-run:dev',
      user: `${process.getuid!()}:${process.getgid!()}`,
    });
    await installer.install('prettier', '3.3.3', dir);
    expect(await readlink(join(dir, 'bin', 'prettier'))).toMatch(/node_modules\/prettier\/bin\/prettier/);
    expect((await stat(join(dir, 'lib', 'node_modules', 'prettier', 'package.json'))).uid).toBe(process.getuid!());
    expect((await installer.smoke(dir, 'prettier')).trim()).toBe('3.3.3');
    await expect(installer.install('prettier', '0.0.0-does-not-exist', dir)).rejects.toThrow(/exit 1/);
  });
});

describe.skipIf(!enabled)('provider CLI on first use (task 259)', () => {
  it(
    'a fresh node data dir gets codex from the npm registry, smoke-tested and current; the second run reuses it',
    {
      timeout: 600_000,
    },
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'vibem-tools-first-'));
      try {
        const data = new NodeDataDir(join(root, 'node'), { homes: [join(root, 'home')] });
        await data.init();
        const tools = new ToolManager({
          dataDir: data,
          registry: npmRegistry(),
          installer: containerToolInstaller({
            runtime: new DockerRuntime(),
            image: 'vibemachine-run:dev',
            user: `${process.getuid!()}:${process.getgid!()}`,
          }),
        });
        const latest = await npmRegistry().latest('@openai/codex');
        expect(await tools.ensureCurrent('codex')).toBe(latest);
        expect(await data.currentTool('codex')).toBe(latest);
        expect(await tools.ensureCurrent('codex')).toBeNull();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
