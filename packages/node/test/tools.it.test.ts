// The container tool installer against real Docker and the npm registry (task 211):
//   VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/tools.it.test.ts
// Installs a small npm package with a bin (prettier) the way provider CLIs are installed — npm in a throwaway
// vibemachine-run:dev container as the node's uid into a host directory — then smoke-tests the bin.
import { mkdtemp, readlink, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DockerRuntime } from '../src/docker/runtime.js';
import { containerToolInstaller } from '../src/tools.js';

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
