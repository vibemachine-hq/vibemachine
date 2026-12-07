// stdio MCP sidecar in real Docker (task VM-1058): `VIBEM_IT_MCP_SIDECAR_IMAGE=<run image>` starts a tiny stdio MCP
// server (node -e) through the Docker runtime in the run image: the credential reaches the process env through the
// entrypoint's secret line but not the container config, the memory cap is set, one session serves two callers, and
// stop removes the container's process. Skipped without the variable (needs Docker and a run image) and inside runs
// (`DOCKER_HOST` = the run's Docker proxy, which refuses the runtime's `vibem.*` labels): a node host's check.
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { DockerEngine } from '../src/docker/engine.js';
import { DockerRuntime } from '../src/docker/runtime.js';
import { McpSidecars, type McpSidecarSpec } from '../src/mcp-sidecar.js';

const IMAGE = process.env.VIBEM_IT_MCP_SIDECAR_IMAGE;
const SECRET = `it-sidecar-credential-${Date.now().toString(36)}`;

// A stdio MCP server in one line of JavaScript: initialize, tools/list, tools/call (answers whether it got the token).
const SERVER = `
const rl = require('readline').createInterface({ input: process.stdin });
let inits = 0;
rl.on('line', (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  if (m.id === undefined) return;
  const out = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
  if (m.method === 'initialize') { inits++; return out({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'it' } }); }
  if (m.method === 'tools/list') return out({ tools: [{ name: 'whoami', annotations: { readOnlyHint: true } }] });
  if (m.method === 'tools/call') return out({ content: [{ type: 'text', text: JSON.stringify({ token: process.env.MCP_TOKEN || null, region: process.env.REGION, inits, user: process.getuid() }) }] });
});
`;

describe.skipIf(!IMAGE || !!process.env.DOCKER_HOST)('stdio MCP sidecar in Docker (VM-1058)', () => {
  const key = `IT${Date.now().toString(36).toUpperCase()}`;
  const runtime = new DockerRuntime({ engine: new DockerEngine({ timeoutMs: 120_000 }) });
  const sidecars = new McpSidecars({
    runtime,
    image: () => IMAGE!,
    nodeId: 'it-node',
    log: (l) => console.log(l),
  });
  afterAll(async () => {
    await sidecars.stopAll();
  });
  const spec: McpSidecarSpec = {
    key,
    name: 'it',
    command: 'node',
    args: ['-e', SERVER],
    env: { REGION: 'eu' },
    secret_env: { MCP_TOKEN: SECRET },
    memory_mb: 128,
    idle_s: 600,
  };

  it('runs the server capped, with the credential only in its process env', async () => {
    const init = await sidecars.send(spec, { jsonrpc: '2.0', id: 'x', method: 'initialize', params: {} }, 60_000);
    expect(init).toMatchObject({ id: 'x', result: { serverInfo: { name: 'it' } } });
    const [list, call] = await Promise.all([
      sidecars.send(spec, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 30_000),
      sidecars.send(spec, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami' } }, 30_000),
    ]);
    expect(list).toMatchObject({ id: 1, result: { tools: [{ name: 'whoami' }] } });
    const seen = JSON.parse((call as { result: { content: { text: string }[] } }).result.content[0]!.text) as {
      token: string | null;
      region: string;
      inits: number;
    };
    expect(seen).toMatchObject({ token: SECRET, region: 'eu', inits: 1 });

    const name = `vibem-run-mcp-sidecar-${key.toLowerCase()}`;
    const inspect = JSON.parse(execFileSync('docker', ['inspect', name], { encoding: 'utf8' })) as {
      Config: { Env: string[]; Labels: Record<string, string> };
      HostConfig: { Memory: number };
    }[];
    expect(inspect[0]!.HostConfig.Memory).toBe(128 * 1024 * 1024);
    expect(JSON.stringify(inspect[0]!.Config.Env)).not.toContain(SECRET);
    expect(inspect[0]!.Config.Labels).toMatchObject({ 'vibem.kind': 'mcp_sidecar', 'vibem.mcp_sidecar': key });

    expect(await sidecars.stop(key)).toBe(true);
    const state = execFileSync('docker', ['ps', '-a', '--filter', `name=${name}`, '--format', '{{.State}}'], {
      encoding: 'utf8',
    }).trim();
    expect(state === '' || state === 'exited').toBe(true);
  }, 180_000);
});
