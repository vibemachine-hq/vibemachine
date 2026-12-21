// The daily MCP re-check (VM-2193): servers some run gets are checked again on connected nodes once their last check
// is a day old; a failing one opens the server's "fails its check" health item, a passing one resolves it.
import type { Node } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { MCP_RECHECK_AFTER_MS, mcpCheckKey, McpService, seedMcpCatalog } from '../src/mcp/index.js';
import { memoryDb } from './db.js';

let db: MasterDatabase;
beforeEach(() => {
  db = memoryDb();
});
afterEach(() => db.close());

function setup() {
  seedMcpCatalog(db.repos);
  db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  const pi = db.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  let now = Date.parse('2026-12-21T10:00:00Z');
  const failing = new Set<string>();
  const checks: string[] = [];
  const connected: Node[] = [pi];
  const mcp = new McpService({ repos: db.repos, now: () => now });
  mcp.nodes = {
    connectedNodes: () => connected,
    channelSecure: () => true,
    mcpCheck: (nodeId: string, server: { name: string }) => {
      checks.push(`${server.name}@${nodeId}`);
      return Promise.resolve(
        failing.has(server.name)
          ? { ok: false, tools: [], schema_tokens: 0, ms: 3, error: 'HTTP 400 from https://x.example/mcp' }
          : { ok: true, tools: ['t'], schema_tokens: 100, ms: 3, error: null },
      );
    },
  } as never;
  return {
    mcp,
    pi,
    failing,
    checks,
    connected,
    advance: (ms: number) => (now += ms),
  };
}

const healthItem = (key: string) =>
  db.repos.inbox.list({ status: 'open', type: 'health' }).find((i) => i.dedup_key === key);

describe('daily MCP re-check (VM-2193)', () => {
  it('checks the servers runs get, then again only after a day; a failure opens the health item', async () => {
    const t = setup();
    const inUse = t.mcp.serversInUse();
    // The default mode lists (dev: context7, test: playwright, …); the built-in vibem server is checked on the master.
    expect(inUse).toEqual(expect.arrayContaining(['context7', 'playwright']));
    expect(inUse).not.toContain('vibem');

    const first = await t.mcp.recheckDue();
    expect(first.map((r) => r.name).sort()).toEqual([...inUse].sort());
    expect(t.checks).toHaveLength(inUse.length);

    // Within the day: nothing runs again.
    t.advance(MCP_RECHECK_AFTER_MS - 60_000);
    expect(await t.mcp.recheckDue()).toEqual([]);

    // A day later the server fails: its check is recorded and the existing "fails its check" item opens.
    t.failing.add('context7');
    t.advance(60_000);
    const second = await t.mcp.recheckDue();
    expect(second).toHaveLength(inUse.length);
    expect(db.repos.mcpChecks.get('context7', t.pi.id)).toMatchObject({ ok: false });
    expect(healthItem(mcpCheckKey('context7', t.pi.id))?.title).toBe('MCP server context7 fails its check on pi');

    // Failing servers stay in the re-check (runs lose them until one passes); a pass resolves the item.
    expect(t.mcp.serversInUse()).toContain('context7');
    t.failing.clear();
    t.advance(MCP_RECHECK_AFTER_MS);
    await t.mcp.recheckDue();
    expect(healthItem(mcpCheckKey('context7', t.pi.id))).toBeUndefined();
  });

  it('a disabled server or one no mode lists is not re-checked; no connected node: nothing to do', async () => {
    const t = setup();
    const ctx = db.repos.mcpCatalog.get('context7')!;
    db.repos.mcpCatalog.upsert({ ...ctx, enabled: false });
    expect(t.mcp.serversInUse()).not.toContain('context7');
    expect(t.mcp.serversInUse()).not.toContain('deepwiki'); // in the catalog, in no mode list
    t.connected.length = 0;
    expect(await t.mcp.recheckDue()).toEqual([]);
    expect(t.checks).toEqual([]);
  });

  it('a node that fails to answer is tried again on the next tick, the rest still run', async () => {
    const t = setup();
    const inUse = t.mcp.serversInUse();
    const real = t.mcp.nodes!.mcpCheck.bind(t.mcp.nodes);
    let calls = 0;
    t.mcp.nodes!.mcpCheck = (nodeId, server) =>
      ++calls === 1 ? Promise.reject(new Error('node timed out')) : real(nodeId, server);
    const logged: string[] = [];
    const ran = await t.mcp.recheckDue((msg) => logged.push(msg));
    expect(ran).toHaveLength(inUse.length - 1);
    expect(logged[0]).toMatch(/^MCP re-check of \S+ on pi did not run$/);
    expect(await t.mcp.recheckDue()).toHaveLength(1);
  });
});
