// MCP installs on nodes (task 257): the install service (install, then check, per node), the job route, the check
// target carrying the install spec, and the seed migration of built-ins that left the run image.
import type { McpServer, Node } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { BUILTIN_MCP, mcpInstallRunner, McpService, nodeInstallable, seedMcpCatalog } from '../src/mcp/index.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

function fakeNodes(nodes: Node[], failInstall: string[] = []) {
  const installs: string[] = [];
  const checks: { node: string; install: unknown }[] = [];
  return {
    installs,
    checks,
    nodes: {
      connectedNodes: () => nodes,
      channelSecure: () => true,
      mcpInstall: (nodeId: string, server: { name: string; install: McpServer['install'] }) => {
        installs.push(`${nodeId}:${server.name}@${server.install?.version}`);
        if (failInstall.includes(nodeId)) return Promise.reject(new Error('npm ERR! 404'));
        return Promise.resolve({ tool: `mcp-${server.name}`, version: server.install!.version!, installed: true });
      },
      mcpCheck: (nodeId: string, server: { install?: unknown }) => {
        checks.push({ node: nodeId, install: server.install });
        return Promise.resolve({ ok: true, tools: ['resolve-library-id', 'get-docs'], schema_tokens: 900, ms: 5 });
      },
    },
  };
}

describe('MCP installs on nodes (task 257)', () => {
  it('installs then checks on every connected node; failures are per node; non-installable entries are refused', async () => {
    seedMcpCatalog(db.repos);
    const a = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    const b = db.repos.nodes.create({ name: 'x86', url: 'http://x86', arch: 'amd64' } as never);
    const fake = fakeNodes([a, b], [b.id]);
    const mcp = new McpService({ repos: db.repos });
    mcp.nodes = fake.nodes as never;
    const log: string[] = [];
    const res = await mcp.install('context7', {}, (l) => log.push(l));
    expect(fake.installs).toEqual([`${a.id}:context7@4.8.0`, `${b.id}:context7@4.8.0`]);
    expect(res.nodes.pi).toEqual({
      ok: true,
      tool: 'mcp-context7',
      version: '4.8.0',
      installed: true,
      tools: 2,
      schema_tokens: 900,
    });
    expect(res.nodes.x86).toMatchObject({ ok: false, error: expect.stringContaining('npm ERR! 404') });
    // The check ran against the installed version (the node gets the install spec).
    expect(fake.checks).toEqual([
      { node: a.id, install: { kind: 'npx', package: '@upstash/context7-mcp', version: '4.8.0' } },
    ]);
    expect(log.join('\n')).toMatch(/pi: installed mcp-context7 4.8.0/);
    // Remote servers have nothing to install (gitea is a binary node install since task 291).
    await expect(mcp.install('deepwiki', {})).rejects.toMatchObject({ statusCode: 400 });
  });

  it('the job that failed on every node names each node and its reason (VM-2726)', async () => {
    seedMcpCatalog(db.repos);
    const a = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    const mcp = new McpService({ repos: db.repos });
    mcp.nodes = fakeNodes([a], [a.id]).nodes as never;
    await expect(mcpInstallRunner(mcp)({ params: { name: 'context7' }, log: () => {} } as never)).rejects.toThrow(
      'installing context7 failed on every node: pi: npm ERR! 404',
    );
  });

  it('built-ins: every stdio server is a node install; an older catalog entry (preinstalled) moves to it', () => {
    const installable = BUILTIN_MCP.filter((m) => nodeInstallable(m as McpServer)).map((m) => m.name);
    expect(installable).toEqual(['playwright', 'chrome-devtools', 'context7', 'fetch', 'gitea']);
    db.repos.mcpCatalog.upsert({ ...BUILTIN_MCP.find((m) => m.name === 'gitea')!, install: { kind: 'preinstalled' } });
    db.repos.mcpCatalog.upsert({
      ...BUILTIN_MCP.find((m) => m.name === 'context7')!,
      install: { kind: 'preinstalled' },
    });
    db.repos.mcpCatalog.upsert({
      ...BUILTIN_MCP.find((m) => m.name === 'fetch')!,
      install: { kind: 'uvx', package: 'mcp-server-fetch', version: '2025.1.1' }, // an owner's own pin stays
    });
    seedMcpCatalog(db.repos);
    expect(db.repos.mcpCatalog.get('context7')!.install).toEqual({
      kind: 'npx',
      package: '@upstash/context7-mcp',
      version: '4.8.0',
    });
    expect(db.repos.mcpCatalog.get('fetch')!.install?.version).toBe('2025.1.1');
    // gitea-mcp left the run image (task 291): a seeded `preinstalled` entry becomes the binary install.
    expect(db.repos.mcpCatalog.get('gitea')!.install).toMatchObject({ kind: 'binary', version: '1.13.0' });
  });

  it('browser servers run Chromium without its sandbox; entries on the old args move, owner edits stay (VM-92)', () => {
    const chromium = '/usr/local/bin/chromium';
    expect(BUILTIN_MCP.find((m) => m.name === 'playwright')!.args).toContain('--no-sandbox');
    expect(BUILTIN_MCP.find((m) => m.name === 'chrome-devtools')!.args).toContain('--chromeArg=--no-sandbox');
    db.repos.mcpCatalog.upsert({
      ...BUILTIN_MCP.find((m) => m.name === 'playwright')!,
      args: ['--headless', '--isolated', '--executable-path', chromium],
    });
    const edited = ['--headless', '--executablePath', chromium, '--viewport', '1280x720'];
    db.repos.mcpCatalog.upsert({ ...BUILTIN_MCP.find((m) => m.name === 'chrome-devtools')!, args: edited });
    seedMcpCatalog(db.repos);
    expect(db.repos.mcpCatalog.get('playwright')!.args).toEqual([
      '--headless',
      '--isolated',
      '--no-sandbox',
      '--executable-path',
      chromium,
    ]);
    expect(db.repos.mcpCatalog.get('chrome-devtools')!.args).toEqual(edited);
  });

  it('the gitea server carries its darwin asset; an entry on the Linux-only URL moves, other versions stay (VM-2172)', async () => {
    const { mcpToolSpec } = await import('@vibem/node');
    const gitea = BUILTIN_MCP.find((m) => m.name === 'gitea')!;
    const server = { name: 'gitea', command: gitea.command ?? null, install: gitea.install as never };
    expect(mcpToolSpec(server, 'arm64')!.spec.binary).toMatchObject({
      url: 'https://gitea.com/gitea/gitea-mcp/releases/download/v1.13.0/gitea-mcp_Linux_arm64.tar.gz',
      sha256: 'b12335dbf1590e3f306a376789de192d37e9ae7729c28272081764d0dca87b07',
    });
    expect(mcpToolSpec(server, 'x64', 'darwin-amd64')!.spec.binary).toMatchObject({
      url: 'https://gitea.com/gitea/gitea-mcp/releases/download/v1.13.0/gitea-mcp_Darwin_x86_64.tar.gz',
      sha256: '501d4ca9719a089487a5dedffe3321522019b49397e3bdf46fc9b74b35fb7b0f',
    });
    const linuxOnly = {
      ...gitea.install!,
      package: 'https://gitea.com/gitea/gitea-mcp/releases/download/v{version}/gitea-mcp_Linux_{arch}.tar.gz',
      os: undefined,
    };
    db.repos.mcpCatalog.upsert({ ...gitea, install: linuxOnly });
    seedMcpCatalog(db.repos);
    expect(db.repos.mcpCatalog.get('gitea')!.install).toEqual(gitea.install);
    // An owner's pin of another version keeps its install.
    db.repos.mcpCatalog.upsert({ ...gitea, install: { ...linuxOnly, version: '1.12.0' } });
    seedMcpCatalog(db.repos);
    expect(db.repos.mcpCatalog.get('gitea')!.install).toMatchObject({ version: '1.12.0', package: linuxOnly.package });
  });
});
