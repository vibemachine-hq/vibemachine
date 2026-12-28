// Real Docker check of the built-in MCP catalog (tasks 40, 257): servers with a node install (npx → npm, uvx → uv) are
// installed from their registries into a temp node data dir the way nodes do it (`mcp.install`), then every stdio
// server starts in vibemachine-run:dev with --network none — installed ones from /vibem/tools — and lists its tools.
// VIBEM_IT_RUN_IMAGE overrides the run image.
//   VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/mcp-check.it.test.ts
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { Runtime, RuntimeExit, RuntimeSpec } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BUILTIN_MCP } from '../../master/src/mcp/catalog.js';
import { NodeDataDir } from '../src/data-dir.js';
import { DockerRuntime } from '../src/docker/runtime.js';
import { DockerCli, IMAGE_LABELS, ProjectImages, projectImageName } from '../src/images.js';
import { checkOnNode } from '../src/mcp-check.js';
import { containerToolInstaller, mcpToolSpec, ToolManager } from '../src/tools.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const runImage = process.env.VIBEM_IT_RUN_IMAGE || 'vibemachine-run:dev';
const runtime = new DockerRuntime();
let root: string | undefined;
let data: NodeDataDir;
let tools: ToolManager;

beforeAll(async () => {
  if (!enabled) return;
  root = await mkdtemp(join(tmpdir(), 'vibem-mcp-it-'));
  data = new NodeDataDir(join(root, 'node'), { homes: [join(root, 'home')] });
  await data.init();
  tools = new ToolManager({
    dataDir: data,
    registry: { latest: () => Promise.reject(new Error('MCP installs are pinned')) },
    installer: containerToolInstaller({
      runtime,
      image: runImage,
      user: `${process.getuid!()}:${process.getgid!()}`,
    }),
  });
});

afterAll(async () => {
  if (!enabled) return;
  const ids = execFileSync('docker', ['ps', '-aq', '--filter', 'label=vibem.kind=mcp_install'], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
  if (root) await rm(root, { recursive: true, force: true });
});

describe.skipIf(!enabled)('built-in MCP servers on a node (tasks 40, 257)', () => {
  const stdio = BUILTIN_MCP.filter((m) => m.transport === 'stdio');
  it.each(stdio.map((m) => [m.name, m] as const))(
    '%s installs (when it has a node install) and lists its tools offline',
    async (_name, m) => {
      const server = { name: m.name, command: m.command ?? null, install: m.install ?? null };
      const spec = mcpToolSpec(server);
      if (spec) {
        expect(await tools.ensureMcp(server)).toMatchObject({
          tool: spec.tool,
          version: spec.version,
          installed: true,
        });
        expect(await data.currentTool(spec.tool)).toBe(spec.version);
      }
      const env: Record<string, string> =
        m.name === 'gitea' ? { GITEA_HOST: 'http://127.0.0.1:9', GITEA_ACCESS_TOKEN: 'check' } : {};
      const r = await checkOnNode(
        {
          name: m.name,
          transport: 'stdio',
          command: m.command ?? null,
          args: m.args ?? [],
          env,
          install: m.install ?? null,
        },
        data,
        { runtime, image: runImage, timeoutMs: 60_000, network: 'none' },
      );
      expect(r.ok, r.error).toBe(true);
      expect(r.tools.length).toBeGreaterThan(0);
      expect(r.schema_tokens).toBeGreaterThan(0);
    },
    600_000,
  );

  it('a server whose version is not installed fails its check with the install command', async () => {
    const r = await checkOnNode(
      {
        name: 'context7',
        transport: 'stdio',
        command: 'context7-mcp',
        args: [],
        install: { kind: 'npx', package: '@upstash/context7-mcp', version: '0.0.1' },
      },
      data,
      { runtime, image: runImage },
    );
    expect(r).toMatchObject({
      ok: false,
      error: expect.stringMatching(/not installed on this node \(vibem mcp install context7\)/),
    });
  });
});

/** `docker run` without labels, for a check inside a run. */
const cliRuntime = {
  start: (spec: RuntimeSpec) => {
    const name = `vibem-test-mcpcheck-${Date.now().toString(36)}`;
    const env = Object.entries(spec.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    const limits = ['--memory', `${spec.limits?.memoryMb ?? 512}m`, '--network', spec.network ?? 'none'];
    const child = spawn(
      'docker',
      ['run', '--rm', '--name', name, ...limits, ...env, spec.image ?? runImage, ...spec.argv],
      {
        stdio: ['ignore', 'pipe', 'pipe'] as const,
      },
    );
    const exit = new Promise<RuntimeExit>((r) =>
      child.on('close', (code: number | null) => r({ exitCode: code, killed: false })),
    );
    const lines = new PassThrough();
    child.stdout.pipe(lines, { end: false });
    child.stderr.pipe(lines, { end: false });
    void exit.then(() => lines.end());
    return Promise.resolve({
      id: name,
      output: () => createInterface({ input: lines }),
      wait: () => exit,
      stop: () => {
        spawnSync('docker', ['rm', '-f', name]);
        return exit;
      },
    });
  },
} as unknown as Runtime;

describe.skipIf(!enabled)('a server that exists only in the project run image (VM-3083)', () => {
  // Inside a run its Docker proxy sets the `vibem.*` labels itself and refuses other values: start and build without.
  const inRun = Boolean(process.env.VIBEM_RUN_ID);
  const unlabelled = (labels: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(labels).filter(([k]) => !inRun || !k.startsWith('vibem.')));
  const cli = new DockerCli();
  const project = { id: '01IT3083', slug: `vibem-it-${Date.now().toString(36)}` };
  const images = new ProjectImages({
    inspect: async (ref) => {
      const info = await cli.inspect(ref);
      // The run's proxy labelled the build with the run's own project.
      if (info && inRun && ref.startsWith('vibem-project-')) project.id = info.labels[IMAGE_LABELS.project]!;
      return info;
    },
    build: (spec) => cli.build({ ...spec, labels: unlabelled(spec.labels) }),
    tag: (from, to) => cli.tag(from, to),
  });
  const target = { name: 'only-here', transport: 'stdio' as const, command: 'only-here-mcp', args: [], project };
  const check = (command = target.command) =>
    checkOnNode({ ...target, command }, data, {
      runtime: inRun ? cliRuntime : runtime,
      image: runImage,
      projectImage: (p) => images.current(p),
      timeoutMs: 30_000,
      network: 'none',
    });
  const built: string[] = [];
  afterAll(() => {
    if (built.length) execFileSync('docker', ['rmi', '-f', ...built, `${projectImageName(project.slug)}:latest`]);
  });

  it('is not in the plain image, passes once a run built the project image, and a broken one fails there', async () => {
    expect(await check()).toMatchObject({
      ok: false,
      project_image: false,
      error: expect.stringMatching(/exit 127.*not found/),
    });
    const ws = join(root!, 'ws');
    await mkdir(join(ws, '.vibemachine'), { recursive: true });
    const answers = [
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'hello' }] } },
    ];
    await writeFile(
      join(ws, '.vibemachine', 'only-here-mcp'),
      `#!/bin/sh\nread -r line\n${answers.map((a) => `echo '${JSON.stringify(a)}'`).join('\n')}\n`,
    );
    await writeFile(
      join(ws, '.vibemachine', 'Dockerfile'),
      'FROM vibemachine-run:latest\nUSER root\nCOPY only-here-mcp /usr/local/bin/\nRUN chmod 755 /usr/local/bin/only-here-mcp\n',
    );
    const r = await images.ensure({
      projectId: project.id,
      projectSlug: project.slug,
      workspaceDir: ws,
      baseImage: runImage,
      skipTemplate: true,
    });
    built.push(r.image);
    expect(await check()).toMatchObject({ ok: true, tools: ['hello'], project_image: true });
    expect(await check('missing-mcp')).toMatchObject({ ok: false, project_image: true });
  }, 600_000);
});
