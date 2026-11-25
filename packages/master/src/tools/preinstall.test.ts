import { describe, expect, it } from 'vitest';
import { loadEnv } from '../env.js';
import { preinstallList, ToolPreinstallTrigger } from './preinstall.js';

describe('tool preinstall list (task 266)', () => {
  it('resolves setup choices: recommended, none, lists; unknown tools are refused', () => {
    expect(preinstallList('recommended')).toEqual(['claude', 'codex', 'playwright']);
    expect(preinstallList('none')).toEqual([]);
    expect(preinstallList('codex, playwright,codex')).toEqual(['codex', 'playwright']);
    expect(preinstallList(['chrome-devtools-mcp'])).toEqual(['chrome-devtools-mcp']);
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
