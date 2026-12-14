// The built-in vibem-mcp catalog entry (task 350): on for controller/chat sessions, off for work runs, its context
// cost computed on the master from the mode's allowlist, and its check run without a node round trip.
import { allMcpTools, CHAT_MCP_TOOLS, CONTROLLER_MCP_TOOLS, toolsContextCost } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { McpService, seedMcpCatalog, vibemMcpCost } from '../src/mcp/index.js';
import { callerOf } from '../src/mcp/service.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
  seedMcpCatalog(db.repos);
});
afterEach(() => db.close());

describe('vibem-mcp in sessions (task 350)', () => {
  it('is seeded as a preinstalled stdio entry taking the session API and token', () => {
    expect(db.repos.mcpCatalog.get('vibem')).toMatchObject({
      builtin: true,
      transport: 'stdio',
      command: 'vibem-mcp',
      install: { kind: 'preinstalled' },
      env: { VIBEM_API: '${VIBEM_API}', VIBEM_TOKEN: '${VIBEM_TOKEN}', VIBEM_MCP_TOOLS: '' },
    });
  });

  it('controller and chat sessions get it with the lean allowlist cost; work runs do not', () => {
    const project = db.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const mcp = new McpService({ repos: db.repos });
    const ctl = mcp.forProject(project, 'controller');
    expect(ctl.servers.map((s) => s.name)).toEqual(['vibem']);
    expect(ctl.unchecked).toEqual([]);
    // Controllers have a shell: the CLI is their primary interface and the default vibem MCP is the small set for
    // long structured writes (task VM-854; before: decision 61's groups, ≈ 16k tokens).
    const lean = vibemMcpCost([...CONTROLLER_MCP_TOOLS], 'controller');
    expect(ctl.schema_tokens).toBe(lean);
    // ≈ 4.4k tokens (create/update/bulk task, attachments, memory and inbox writes; VM-1892: the `why` argument of
    // VM-1767 pushed it to 4560, dropping zod's safe-integer bounds brought it back; VM-1919: VM-1910's run_profile
    // pushed it to 4783, compacting nullable unions, long-text limits and id patterns brought it to ≈ 4.4k; VM-1770:
    // the example call in the write tools' descriptions, asked for by the owner, adds ≈ 120 → ≈ 4.6k).
    expect(lean).toBeLessThan(4_700);
    expect(lean).toBeLessThan(toolsContextCost(allMcpTools()) / 10);
    const chat = mcp.forProject(project, 'chat');
    expect(chat.servers.map((s) => s.name)).toEqual(['vibem']);
    // Chats hold a run token (VM-813): their cost is the chat allowlist as a run token sees it.
    expect(callerOf('chat')).toBe('run');
    expect(callerOf('controller')).toBe('controller');
    expect(chat.schema_tokens).toBe(vibemMcpCost([...CHAT_MCP_TOOLS], 'run'));
    expect(chat.schema_tokens).toBeLessThan(lean);
    expect(mcp.forProject(project, 'dev').servers.map((s) => s.name)).not.toContain('vibem');
    // A run token sees fewer tools than a controller for the same allowlist ([] = all).
    expect(vibemMcpCost([], 'run')).toBeLessThan(vibemMcpCost([], 'controller'));
  });

  it('the check is answered by the master: ok on every connected node, the full tool list', async () => {
    const node = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
    const mcp = new McpService({ repos: db.repos });
    let nodeCalls = 0;
    mcp.nodes = {
      connectedNodes: () => [node],
      channelSecure: () => true,
      mcpCheck: () => {
        nodeCalls++;
        return Promise.reject(new Error('must not be called'));
      },
    } as never;
    const res = await mcp.check('vibem');
    expect(nodeCalls).toBe(0);
    expect(res.checks).toEqual([
      expect.objectContaining({
        node_name: 'pi',
        ok: true,
        tools: allMcpTools().map((t) => t.name),
        schema_tokens: toolsContextCost(allMcpTools()),
        skipped_env: ['VIBEM_API', 'VIBEM_TOKEN', 'VIBEM_MCP_TOOLS'],
      }),
    ]);
  });
});
