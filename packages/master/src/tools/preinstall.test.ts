import { describe, expect, it } from 'vitest';
import { loadEnv } from '../env.js';
import { preinstallList, ToolPreinstallTrigger } from './preinstall.js';

describe('tool preinstall list (task 266)', () => {
  it('resolves setup choices: recommended, none, lists; unknown tools are refused', () => {
    // The recommended preset of docs/TOOLS-CATALOG.md (task 296).
    expect(preinstallList('recommended')).toEqual([
      'claude',
      'codex',
      'playwright',
      'ripgrep',
      'fd',
      'ast-grep',
      'jq',
      'yq',
      'sqlite3',
      'gitleaks',
      'shellcheck',
      'mcp-playwright',
      'mcp-context7',
      'mcp-gitea',
    ]);
    // Custom entries are selectable too.
    expect(preinstallList('rg2', { rg2: { attr: 'ripgrep', category: 'search', description: 'x' } })).toEqual(['rg2']);
    expect(preinstallList('none')).toEqual([]);
    expect(preinstallList('codex, playwright,codex')).toEqual(['codex', 'playwright']);
    expect(preinstallList(['playwright'])).toEqual(['playwright']);
    expect(() => preinstallList(['vim'])).toThrow(/unknown tool\(s\) vim/);
  });

  it('VIBEM_SETUP_TOOLS is validated', () => {
    expect(loadEnv({ VIBEM_SETUP_TOOLS: 'none' }).setupTools).toBe('none');
    expect(loadEnv({}).setupTools).toBeUndefined();
    expect(() => loadEnv({ VIBEM_SETUP_TOOLS: 'Claude Code' })).toThrow(/VIBEM_SETUP_TOOLS/);
  });

  it('queues a job per connected protocol-8 node with something to install, only for preinstall/exclude changes', () => {
    const queued: string[] = [];
    let data: Record<string, unknown> = { tools: { preinstall: ['codex'], exclude: { old: ['codex'] } } };
    const nodes = [
      { id: 'A', name: 'pi', proto: 8 },
      { id: 'B', name: 'old', proto: 8 },
      { id: 'C', name: 'legacy', proto: 7 },
    ];
    const trigger = new ToolPreinstallTrigger({
      jobs: { enqueue: (input) => (queued.push(input.node_id!), { job: {} as never, created: true }) },
      nodes: {
        connectedNodes: () => nodes as never,
        protocolOf: (id) => nodes.find((n) => n.id === id)!.proto,
        load: (id) => nodes.find((n) => n.id === id) as never,
      },
      repos: { config: { get: () => ({ data, version: 1, updated_at: '' }) } as never },
    });
    trigger.onEvent({ type: 'config.changed', data: { layer: 'global', paths: ['tools.policy.codex'] } });
    trigger.onEvent({ type: 'config.changed', data: { layer: 'project', paths: ['tools.preinstall'] } });
    expect(queued).toEqual([]);
    trigger.onEvent({ type: 'config.changed', data: { layer: 'global', paths: ['tools.preinstall'] } });
    expect(queued).toEqual(['A']); // B excludes codex, C speaks no tools protocol
    data = {};
    trigger.onConnected('A');
    expect(queued).toEqual(['A']);
  });
});

describe('seed catalog in the preinstall job (task 296)', () => {
  it('tool entries install through tools.update, nix entries are left to package_sync, mcp entries use mcp.install', async () => {
    const { memoryDb } = await import('../../test/db.js');
    const { toolPreinstallRunner } = await import('./preinstall.js');
    const db = memoryDb();
    db.repos.config.put({ tools: { preinstall: ['codex', 'ripgrep', 'mcp-context7', 'mcp-gitea'] } });
    const changed: string[] = [];
    const mcp: string[] = [];
    let gitea = false;
    const node = { id: '01NODE0000000000000000000A', name: 'pi' };
    const runner = toolPreinstallRunner({
      nodes: {
        load: () => node as never,
        tools: async () => ({ node_id: node.id, node_name: 'pi', tools: [] }),
        changeTool: async (_n, name) => {
          changed.push(name);
          return { current: '1.0.0' } as never;
        },
      },
      repos: db.repos,
      mcpInstall: async (_n, name) => {
        mcp.push(name);
        if (name === 'gitea' && !gitea) throw new Error('checksum mismatch');
        return { version: '4.8.0', installed: true };
      },
    });
    const logs: string[] = [];
    const res = (await runner({
      params: { node_id: node.id },
      log: (l: string) => logs.push(l),
      progress: () => {},
      signal: new AbortController().signal,
    } as never)) as { tools: Record<string, { outcome: string }> };
    expect(changed).toEqual(['codex']);
    expect(mcp).toEqual(['context7', 'gitea']);
    expect(Object.fromEntries(Object.entries(res.tools).map(([k, v]) => [k, v.outcome]))).toEqual({
      codex: 'installed',
      ripgrep: 'packages',
      'mcp-context7': 'installed',
      'mcp-gitea': 'failed',
    });
    expect(db.repos.inbox.list({ status: 'open' }).map((i) => [i.title, i.type, i.dedup_key])).toEqual([
      ['Tool preinstall failed: mcp-gitea on pi', 'health', `tool-preinstall:mcp-gitea@${node.id}`],
    ]);
    // A failed install on first use of a run (VM-166, runs/dispatch.ts) is resolved by the pass that installs it too.
    const firstUse = db.repos.inbox.create({
      type: 'health',
      title: 'Installing mcp-gitea failed on pi',
      dedup_key: `tool-install:mcp-gitea@${node.id}`,
      created_by: 'system',
    });
    // A later pass that installs it resolves the failure item (task 465).
    gitea = true;
    await runner({
      params: { node_id: node.id },
      log: () => {},
      progress: () => {},
      signal: new AbortController().signal,
    } as never);
    expect(db.repos.inbox.list({ status: 'open' })).toEqual([]);
    expect(
      db.repos.inbox
        .list({ status: 'resolved' })
        .map((i) => i.title)
        .sort(),
    ).toEqual(['Installing mcp-gitea failed on pi', 'Tool preinstall failed: mcp-gitea on pi']);
    expect(db.repos.inbox.get(firstUse.id)?.context).toMatch(/Recovered after .*: the preinstall installed mcp-gitea/);
    db.close();
  });
});

describe('one item per node-level cause (task VM-326)', () => {
  const setup = async (fail: (name: string) => string | null) => {
    const { memoryDb } = await import('../../test/db.js');
    const { toolPreinstallRunner } = await import('./preinstall.js');
    const db = memoryDb();
    db.repos.config.put({ tools: { preinstall: ['claude', 'codex', 'playwright', 'mcp-context7', 'mcp-gitea'] } });
    const node = { id: '01NODE0000000000000000000B', name: 'deck' };
    const state = { fail };
    const runner = toolPreinstallRunner({
      nodes: {
        load: () => node as never,
        tools: async () => ({ node_id: node.id, node_name: 'deck', tools: [] }),
        changeTool: async (_n, name) => {
          const why = state.fail(name);
          if (why) throw new Error(why);
          return { current: '1.0.0' } as never;
        },
      },
      repos: db.repos,
      mcpInstall: async (_n, name) => {
        const why = state.fail(`mcp-${name}`);
        if (why) throw new Error(why);
        return { version: '1.0.0', installed: true };
      },
    });
    const pass = () =>
      runner({
        params: { node_id: node.id },
        log: () => {},
        progress: () => {},
        signal: new AbortController().signal,
      } as never);
    const open = () => db.repos.inbox.list({ status: 'open' }).map((i) => [i.title, i.dedup_key]);
    return { db, node, state, pass, open };
  };
  const NO_IMAGE = 'POST /containers/create: No such image: vibemachine-run:latest';

  it('no run image on the node: one item naming the cause and every tool, resolved by a clean pass', async () => {
    const { db, node, state, pass, open } = await setup(() => NO_IMAGE);
    await pass();
    expect(open()).toEqual([
      ['Tool preinstall failed on deck: the run image is missing on the node', `tool-preinstall-node:${node.id}`],
    ]);
    const item = db.repos.inbox.list({ status: 'open' })[0]!;
    expect(item.type).toBe('health');
    expect(item.node_id).toBe(node.id);
    expect(item.context).toContain('tools: claude, codex, playwright, mcp-context7, mcp-gitea');
    expect(item.context).toContain('vibem node update');
    // A second pass with the same cause: still one item.
    await pass();
    expect(open()).toHaveLength(1);
    state.fail = () => null;
    await pass();
    expect(open()).toEqual([]);
    expect(db.repos.inbox.get(item.id)?.context).toMatch(
      /Recovered after .*: a later preinstall pass had no node-level/,
    );
    db.close();
  });

  it('a tool-specific failure keeps its own item; the same unknown error for several tools is one cause', async () => {
    const { db, node, pass, open } = await setup((name) =>
      name === 'codex'
        ? 'npm ERR! 404 @openai/codex@9.9.9 not found'
        : name.startsWith('mcp-')
          ? `proxy refused ${name}: 407`
          : null,
    );
    await pass();
    expect(open().sort()).toEqual([
      ['Tool preinstall failed on deck: 2 tools, one cause', `tool-preinstall-node:${node.id}`],
      ['Tool preinstall failed: codex on deck', `tool-preinstall:codex@${node.id}`],
    ]);
    const nodeItem = db.repos.inbox
      .list({ status: 'open' })
      .find((i) => i.dedup_key?.startsWith('tool-preinstall-node'));
    expect(nodeItem!.context).toContain('- proxy refused <tool>: 407\n  tools: mcp-context7, mcp-gitea');
    db.close();
  });
});
