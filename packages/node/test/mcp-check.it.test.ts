// Real Docker check of the built-in MCP catalog (tasks 40, 257): servers with a node install (npx → npm, uvx → uv) are
// installed from their registries into a temp node data dir the way nodes do it (`mcp.install`), then every stdio
// server starts in vibemachine-run:dev with --network none — installed ones from /vibem/tools — and lists its tools.
//   VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/mcp-check.it.test.ts
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BUILTIN_MCP } from '../../master/src/mcp/catalog.js';
import { NodeDataDir } from '../src/data-dir.js';
import { DockerRuntime } from '../src/docker/runtime.js';
import { checkOnNode } from '../src/mcp-check.js';
import { containerToolInstaller, mcpToolSpec, ToolManager } from '../src/tools.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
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
      image: 'vibemachine-run:dev',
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
        { runtime, image: 'vibemachine-run:dev', timeoutMs: 60_000, network: 'none' },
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
      { runtime, image: 'vibemachine-run:dev' },
    );
    expect(r).toMatchObject({
      ok: false,
      error: expect.stringMatching(/not installed on this node \(vibem mcp install context7\)/),
    });
  });
});
