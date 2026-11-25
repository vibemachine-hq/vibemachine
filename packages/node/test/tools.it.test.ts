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

describe.skipIf(!enabled)('playwright as a node tool (task 288)', () => {
  it(
    'installs playwright with its Chromium into the version dir; bin/chromium links the browser and runs',
    { timeout: 900_000 },
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'vibem-tools-pw-'));
      try {
        const data = new NodeDataDir(join(root, 'node'), { homes: [join(root, 'home')] });
        await data.init();
        const runtime = new DockerRuntime();
        const tools = new ToolManager({
          dataDir: data,
          registry: { latest: () => Promise.resolve('1.65.1') },
          installer: containerToolInstaller({
            runtime,
            image: 'vibemachine-run:dev',
            user: `${process.getuid!()}:${process.getgid!()}`,
          }),
        });
        expect(await tools.ensureCurrent('playwright')).toBe('1.65.1');
        const dir = join(root, 'node', 'tools', 'playwright', '1.65.1');
        expect(await readlink(join(dir, 'bin', 'chromium'))).toMatch(
          /^\.\.\/browsers\/chromium-\d+\/chrome-linux[^/]*\/chrome$/,
        );
        const session = await data.sessionData();
        expect(session.env.PLAYWRIGHT_BROWSERS_PATH).toBe('/vibem/tools/playwright/1.65.1/browsers');
        // The image's wrapper finds the tool's Chromium on the session PATH (offline, read-only tools).
        const handle = await runtime.start({
          runId: `tool-pw-check-${Date.now().toString(36)}`,
          image: 'vibemachine-run:dev',
          argv: ['/usr/local/bin/chromium', '--version'],
          env: session.env,
          cwd: '/tmp',
          mounts: session.mounts.filter((m) => m.target === '/vibem/tools'),
          limits: { memoryMb: 512, cpus: 1, pids: 256 },
          user: `${process.getuid!()}:${process.getgid!()}`,
        });
        const lines: string[] = [];
        for await (const line of handle.output()) lines.push(line);
        expect((await handle.wait()).exitCode).toBe(0);
        expect(lines.join('\n')).toMatch(/(Chromium|Chrome for Testing) \d+/);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
