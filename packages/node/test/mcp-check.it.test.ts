// Real Docker check of the built-in MCP catalog (task 40): every seeded stdio server starts in vibemachine-run:dev
// and lists its tools, offline (network none is not needed: the check sends no tool calls).
//   VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/mcp-check.it.test.ts
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { BUILTIN_MCP } from '../../master/src/mcp/catalog.js';
import { DockerRuntime } from '../src/docker/runtime.js';
import { checkMcpServer } from '../src/mcp-check.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const runtime = new DockerRuntime();

afterAll(() => {
  if (!enabled) return;
  const ids = execFileSync('docker', ['ps', '-aq', '--filter', 'label=vibem.kind=mcp-check'], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
});

describe.skipIf(!enabled)('built-in MCP servers in the run image (task 40)', () => {
  const stdio = BUILTIN_MCP.filter((m) => m.transport === 'stdio');
  it.each(stdio.map((m) => [m.name, m] as const))(
    '%s lists its tools',
    async (_name, m) => {
      const env: Record<string, string> =
        m.name === 'gitea' ? { GITEA_HOST: 'http://127.0.0.1:9', GITEA_ACCESS_TOKEN: 'check' } : {};
      const r = await checkMcpServer(
        { name: m.name, transport: 'stdio', command: m.command ?? null, args: m.args ?? [], env },
        { runtime, image: 'vibemachine-run:dev', timeoutMs: 60_000 },
      );
      expect(r.ok, r.error).toBe(true);
      expect(r.tools.length).toBeGreaterThan(0);
      expect(r.schema_tokens).toBeGreaterThan(0);
    },
    90_000,
  );
});
