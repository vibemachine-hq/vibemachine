import { describe, expect, it } from 'vitest';
import { loadEnv } from '../env.js';
import { JobDeferred } from '../jobs/index.js';
import {
  PREINSTALL_DEFER_MS,
  preinstallFailures,
  preinstallList,
  toolPreinstallJob,
  ToolPreinstallTrigger,
} from './preinstall.js';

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
      job: { result: null },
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
      job: { result: null },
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

describe('failures of the last pass for GET /nodes/:id/tools (VM-2709)', () => {
  it('names what failed with its reason; nothing while a pass waits or runs, nor what is there by now', async () => {
    const { memoryDb } = await import('../../test/db.js');
    const db = memoryDb();
    db.repos.config.put({
      tools: { preinstall: ['claude', 'codex', 'ripgrep', 'mcp-gitea'], exclude: { pi: ['codex'] } },
    });
    const created = db.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const node = { id: created.id, name: 'pi' };
    const failures = (installed: Parameters<typeof preinstallFailures>[2] = []) =>
      preinstallFailures(db.repos, node, installed).map((f) => [f.name, f.error]);
    expect(failures()).toEqual([]);

    const first = db.repos.jobs.create(toolPreinstallJob(node.id, 'system'));
    expect(failures()).toEqual([]);
    const tools = {
      claude: { outcome: 'failed', version: null, error: 'no Docker' },
      codex: { outcome: 'failed', version: null, error: 'no Docker' },
      ripgrep: { outcome: 'packages', version: null },
      'mcp-gitea': { outcome: 'failed', version: null, error: 'checksum mismatch' },
    };
    db.repos.jobs.update(first.id, { status: 'succeeded', result: { node_id: node.id, tools } });
    // Not codex, which this node skips.
    expect(failures()).toEqual([
      ['claude', 'no Docker'],
      ['mcp-gitea', 'checksum mismatch'],
    ]);
    expect(failures([{ name: 'claude', package: null, current: '2.1.3', versions: ['2.1.3'] }])).toEqual([
      ['mcp-gitea', 'checksum mismatch'],
    ]);

    const second = db.repos.jobs.create(toolPreinstallJob(node.id, 'system'));
    db.repos.jobs.update(second.id, { status: 'running' });
    expect(failures()).toEqual([]);
    // It ended without a result: every listed tool the node lacks, but not the Nix entry of package_sync.
    db.repos.jobs.update(second.id, { status: 'failed', error: 'node disconnected' });
    expect(failures()).toEqual([
      ['claude', 'node disconnected'],
      ['mcp-gitea', 'node disconnected'],
    ]);
    db.close();
  });
});

describe('one item per node-level cause (task VM-326)', () => {
  const setup = async (fail: (name: string) => string | null, deferred?: Set<string>) => {
    const { memoryDb } = await import('../../test/db.js');
    const { toolPreinstallRunner } = await import('./preinstall.js');
    const db = memoryDb();
    db.repos.config.put({ tools: { preinstall: ['claude', 'codex', 'playwright', 'mcp-context7', 'mcp-gitea'] } });
    const node = { id: '01NODE0000000000000000000B', name: 'deck' };
    const state = { fail, calls: 0 };
    const runner = toolPreinstallRunner({
      nodes: {
        load: () => node as never,
        tools: async () => ({ node_id: node.id, node_name: 'deck', tools: [] }),
        changeTool: async (_n, name) => {
          state.calls++;
          const why = state.fail(name);
          if (why) throw new Error(why);
          return { current: '1.0.0' } as never;
        },
      },
      repos: db.repos,
      ...(deferred ? { deferred } : {}),
      mcpInstall: async (_n, name) => {
        state.calls++;
        const why = state.fail(`mcp-${name}`);
        if (why) throw new Error(why);
        return { version: '1.0.0', installed: true };
      },
    });
    const pass = () =>
      runner({
        job: { result: null },
        params: { node_id: node.id },
        log: () => {},
        progress: () => {},
        signal: new AbortController().signal,
      } as never);
    const open = () => db.repos.inbox.list({ status: 'open' }).map((i) => [i.title, i.dedup_key]);
    return { db, node, state, pass, open, runner };
  };
  const NO_IMAGE = 'POST /containers/create: No such image: vibemachine-run:latest';

  it('no run image on the node: the pass is deferred quietly, no item, and runs again after the node’s next run (VM-666)', async () => {
    const deferred = new Set<string>();
    const { db, node, state, open, runner } = await setup(() => NO_IMAGE, deferred);
    // An item from before VM-666 (one per node-level cause) is resolved by the deferred pass.
    db.repos.inbox.create({
      type: 'health',
      title: 'Tool preinstall failed on deck: the run image is missing on the node',
      dedup_key: `tool-preinstall-node:${node.id}`,
      node_id: node.id,
      created_by: 'system',
    } as never);
    const lines: string[] = [];
    // Not a success (VM-1851): the runner defers the job, with the result and a delay that grows per deferral.
    const err = (await runner({
      job: { result: null },
      params: { node_id: node.id },
      log: (l: string) => lines.push(l),
      progress: () => {},
      signal: new AbortController().signal,
    } as never).catch((e: unknown) => e)) as JobDeferred;
    expect(err).toBeInstanceOf(JobDeferred);
    expect(err.message).toBe('deck has no run image yet');
    expect(err.retryInMs).toBe(PREINSTALL_DEFER_MS.base);
    const res = err.result as { tools: Record<string, { outcome: string }>; deferred?: string; deferrals?: number };
    expect(open()).toEqual([]);
    expect(res.deferred).toBe('no run image yet');
    expect(res.deferrals).toBe(1);
    expect(Object.values(res.tools).map((t) => t.outcome)).toEqual(Array(5).fill('deferred'));
    expect(state.calls).toBe(1); // stopped after the first helper container failed
    expect(lines.join('\n')).toMatch(/deferred: deck has no run image yet .*tries again in 60 s/);
    // The third deferral in a row waits 4 minutes.
    const third = (await runner({
      job: { result: { deferrals: 2 } },
      params: { node_id: node.id },
      log: () => {},
      progress: () => {},
      signal: new AbortController().signal,
    } as never).catch((e: unknown) => e)) as JobDeferred;
    expect(third.retryInMs).toBe(4 * 60_000);
    expect(deferred.has(node.id)).toBe(true);
    // The trigger: an ended run on that node queues the pass again (once); other events and nodes do not.
    const queued: string[] = [];
    let connected = true;
    const trigger = new ToolPreinstallTrigger({
      jobs: { enqueue: (j: { node_id: string }) => (queued.push(j.node_id), {}) } as never,
      nodes: {
        connectedNodes: () => (connected ? [node] : []) as never,
        protocolOf: () => 99,
        load: () => node as never,
      },
      repos: db.repos,
      deferred,
    });
    trigger.onEvent({ type: 'run.ended', data: { run: { node_id: '01NODE0000000000000000000X' } } } as never);
    trigger.onEvent({ type: 'run.queued', data: { run: { node_id: node.id } } } as never);
    expect(queued).toEqual([]);
    // Offline when the run ended: stays deferred for the next one.
    connected = false;
    trigger.onEvent({ type: 'run.ended', data: { run: { node_id: node.id } } } as never);
    expect(queued).toEqual([]);
    expect(deferred.has(node.id)).toBe(true);
    connected = true;
    trigger.onEvent({ type: 'run.ended', data: { run: { node_id: node.id } } } as never);
    trigger.onEvent({ type: 'run.ended', data: { run: { node_id: node.id } } } as never);
    expect(queued).toEqual([node.id]);
    // The run resolved the image: the pass installs everything and the node is no longer deferred.
    state.fail = () => null;
    await runner({
      job: { result: { deferrals: 3 } },
      params: { node_id: node.id },
      log: () => {},
      progress: () => {},
      signal: new AbortController().signal,
    } as never);
    expect(deferred.has(node.id)).toBe(false);
    expect(open()).toEqual([]);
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

describe('a deferred preinstall job (VM-1851)', () => {
  it('stays queued as deferred, not succeeded, and installs once the node has its run image', async () => {
    const { memoryDb } = await import('../../test/db.js');
    const { JobService } = await import('../jobs/index.js');
    const { toolPreinstallRunner, TOOL_PREINSTALL_JOB } = await import('./preinstall.js');
    let t = Date.parse('2026-12-13T10:00:00.000Z');
    const db = memoryDb(t);
    db.repos.config.put({ tools: { preinstall: ['claude', 'codex'] } });
    const node = { id: '01NODE0000000000000000000C', name: 'fresh' };
    let image = false;
    const installed: string[] = [];
    const deferred = new Set<string>();
    const jobs = new JobService({ db, now: () => t });
    jobs.register(
      TOOL_PREINSTALL_JOB,
      toolPreinstallRunner({
        nodes: {
          load: () => node as never,
          tools: async () => ({ node_id: node.id, node_name: node.name, tools: [] }),
          changeTool: async (_n, name) => {
            if (!image) throw new Error('POST /containers/create: No such image: vibemachine-run:latest');
            installed.push(name);
            return { current: '1.0.0' } as never;
          },
        },
        repos: db.repos,
        deferred,
      }),
    );
    const trigger = new ToolPreinstallTrigger({
      jobs,
      nodes: { connectedNodes: () => [node] as never, protocolOf: () => 99, load: () => node as never },
      repos: db.repos,
      deferred,
    });
    trigger.onConnected(node.id);
    const [queued] = db.repos.jobs.list({ kind: TOOL_PREINSTALL_JOB });
    expect(queued).toMatchObject({ node_id: node.id, status: 'queued' });
    expect(jobs.tick()).toEqual([queued!.id]);
    await jobs.idle();
    const job = () => db.repos.jobs.get(queued!.id)!;
    // Deferred: queued again with a later try, the attempt not counted, the result kept.
    expect(job()).toMatchObject({
      status: 'queued',
      attempts: 0,
      error: null,
      progress: { message: 'deferred: fresh has no run image yet' },
      result: { deferred: 'no run image yet', deferrals: 1 },
      next_attempt_at: new Date(t + PREINSTALL_DEFER_MS.base).toISOString(),
    });
    expect(jobs.tick()).toEqual([]); // not before its time
    // Still no image a minute later: deferred again, twice as long.
    t += PREINSTALL_DEFER_MS.base;
    expect(jobs.tick()).toEqual([queued!.id]);
    await jobs.idle();
    expect(job()).toMatchObject({ status: 'queued', result: { deferrals: 2 } });
    expect(job().next_attempt_at).toBe(new Date(t + 2 * PREINSTALL_DEFER_MS.base).toISOString());
    // The image arrives (installer pull, node settings): the next try installs everything and succeeds.
    image = true;
    t += 2 * PREINSTALL_DEFER_MS.base;
    expect(jobs.tick()).toEqual([queued!.id]);
    await jobs.idle();
    expect(installed).toEqual(['claude', 'codex']);
    expect(job()).toMatchObject({
      status: 'succeeded',
      attempts: 1,
      result: { tools: { claude: { outcome: 'installed' } } },
    });
    expect((job().result as { deferred?: string }).deferred).toBeUndefined();
    expect(deferred.has(node.id)).toBe(false);
    expect(db.repos.jobs.list({ kind: TOOL_PREINSTALL_JOB })).toHaveLength(1);
    await jobs.stop();
    db.close();
  });

  it('a reconnect or an ended run of the node runs a waiting deferred pass at once', async () => {
    const { memoryDb } = await import('../../test/db.js');
    const { JobService } = await import('../jobs/index.js');
    const { toolPreinstallRunner, TOOL_PREINSTALL_JOB } = await import('./preinstall.js');
    const t = Date.parse('2026-12-13T10:00:00.000Z');
    const db = memoryDb(t);
    db.repos.config.put({ tools: { preinstall: ['claude'] } });
    const node = { id: '01NODE0000000000000000000D', name: 'fresh' };
    let image = false;
    const deferred = new Set<string>();
    const jobs = new JobService({ db, now: () => t });
    jobs.register(
      TOOL_PREINSTALL_JOB,
      toolPreinstallRunner({
        nodes: {
          load: () => node as never,
          tools: async () => ({ node_id: node.id, node_name: node.name, tools: [] }),
          changeTool: async () => {
            if (!image) throw new Error('No such image: vibemachine-run:latest');
            return { current: '1.0.0' } as never;
          },
        },
        repos: db.repos,
        deferred,
      }),
    );
    const trigger = new ToolPreinstallTrigger({
      jobs,
      nodes: { connectedNodes: () => [node] as never, protocolOf: () => 99, load: () => node as never },
      repos: db.repos,
      deferred,
    });
    trigger.onConnected(node.id);
    const id = db.repos.jobs.list({ kind: TOOL_PREINSTALL_JOB })[0]!.id;
    jobs.tick();
    await jobs.idle();
    expect(db.repos.jobs.get(id)!.next_attempt_at).not.toBeNull();
    image = true;
    trigger.onEvent({ type: 'run.ended', data: { run: { node_id: node.id } } } as never);
    // The same job, runnable now (no clock moved).
    expect(db.repos.jobs.get(id)!.next_attempt_at).toBeNull();
    expect(jobs.tick()).toEqual([id]);
    await jobs.idle();
    expect(db.repos.jobs.get(id)!.status).toBe('succeeded');
    await jobs.stop();
    db.close();
  });
});
