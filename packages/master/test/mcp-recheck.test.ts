// The daily MCP re-check (VM-2193): servers some run gets are checked again on connected nodes once their last check
// is a day old; a failing one opens the server's "fails its check" health item, a passing one resolves it.
import type { Node, NodeMcpCheckMessage } from '@vibem/shared';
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
  /** What the node says about the project's run image (undefined = an older node). */
  const image: { project?: boolean } = {};
  const sent: NodeMcpCheckMessage['server'][] = [];
  const checks: string[] = [];
  const connected: Node[] = [pi];
  const mcp = new McpService({ repos: db.repos, now: () => now });
  mcp.nodes = {
    connectedNodes: () => connected,
    channelSecure: () => true,
    mcpCheck: (nodeId: string, server: NodeMcpCheckMessage['server']) => {
      sent.push(server);
      const project_image = server.project ? image.project : undefined;
      checks.push(`${server.name}@${nodeId}`);
      return Promise.resolve(
        failing.has(server.name)
          ? {
              ok: false,
              tools: [],
              schema_tokens: 0,
              ms: 3,
              error: 'HTTP 400 from https://x.example/mcp',
              project_image,
            }
          : { ok: true, tools: ['t'], schema_tokens: 100, ms: 3, error: null, project_image },
      );
    },
  } as never;
  return {
    mcp,
    pi,
    failing,
    image,
    sent,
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

describe('project-only servers and the project run image (VM-3083)', () => {
  function withRadare() {
    const t = setup();
    const project = db.repos.projects.resolve('demo')!;
    db.repos.projects.update(project.id, { config_overrides: { mcp: { dev: ['radare2'] } } });
    t.mcp.create({ name: 'radare2', transport: 'stdio', command: 'r2mcp', project: 'demo' } as never);
    const forRuns = (node?: string) => t.mcp.forProject(db.repos.projects.get(project.id)!, 'dev', undefined, node);
    const check = async () => (await t.mcp.check('radare2', { node: 'pi' })).checks[0]!;
    return { ...t, project, forRuns, check, item: () => healthItem(mcpCheckKey('radare2', t.pi.id)) };
  }

  it('sends the project; a pass counts, whatever image it ran in', async () => {
    const t = withRadare();
    t.image.project = true;
    expect(await t.check()).toMatchObject({ ok: true, checkable: true });
    expect(t.sent.at(-1)!.project).toEqual({ id: t.project.id, slug: 'demo' });
    expect(t.forRuns('pi')).toMatchObject({ failing: [], servers: [{ name: 'radare2' }] });
    await t.mcp.check('context7');
    expect(t.sent.at(-1)).not.toHaveProperty('project');
  });

  it.each([false, undefined])(
    'without the project image (node says %s) it is not checkable and stays in',
    async (said) => {
      const t = withRadare();
      t.failing.add('radare2');
      if (said !== undefined) t.image.project = said;
      const c = await t.check();
      expect(c).toMatchObject({ ok: false, checkable: false });
      expect(c.error).toMatch(/^not checkable here: pi has no run image of the project yet .*HTTP 400/);
      for (const node of ['pi', undefined])
        expect(t.forRuns(node)).toMatchObject({ failing: [], servers: [{ name: 'radare2' }], unchecked: ['radare2'] });
      expect(t.item()).toBeUndefined();
    },
  );

  it('a failure in the project image leaves it out with its reason; the health item follows', async () => {
    const t = withRadare();
    t.failing.add('radare2');
    t.image.project = false;
    await t.check();
    t.image.project = true;
    expect(await t.check()).toMatchObject({ ok: false, checkable: true, error: 'HTTP 400 from https://x.example/mcp' });
    for (const node of ['pi', undefined]) expect(t.forRuns(node)).toMatchObject({ failing: ['radare2'], servers: [] });
    expect(t.item()?.context).toContain('HTTP 400');
    t.image.project = false;
    await t.check();
    expect(t.item()).toBeUndefined();
  });

  it('tells the node when the latest work run, on any node, used an image of the project (VM-3107)', async () => {
    const t = withRadare();
    const ran = (mode: 'dev' | 'controller', image: string | null) =>
      db.repos.runs.create({
        project_id: t.project.id,
        mode,
        provider: 'claude',
        model: 'm',
        effort: 'low',
        stamps: { image },
      });
    const own = async () => {
      await t.check();
      return t.sent.at(-1)!.project!.own_image;
    };
    expect(await own()).toBeUndefined();
    ran('dev', 'vibem-project-demo:0123456789abcdef');
    // Neither a controller on the plain image nor a run that has not started yet changes it.
    ran('controller', 'vibemachine-run:latest');
    ran('dev', null);
    expect(await own()).toBe(true);
    // The Dockerfile went away: the plain image is the project's.
    ran('dev', 'vibemachine-run:latest');
    expect(await own()).toBeUndefined();
  });

  it('a failure of a global server or an installed one stays a failure', async () => {
    const t = withRadare();
    t.failing.add('context7').add('pinned');
    const install = { kind: 'npx', package: 'pinned', version: '1.0.0' };
    t.mcp.create({ name: 'pinned', transport: 'stdio', command: 'pinned', install, project: 'demo' } as never);
    t.image.project = false;
    for (const name of ['context7', 'pinned'])
      expect((await t.mcp.check(name)).checks[0]).toMatchObject({ ok: false, checkable: true });
  });
});
