// vibem-mcp tools and JSON-RPC handler (task 144).
/* eslint-disable @typescript-eslint/no-explicit-any -- JSON-RPC answers are inspected loosely in assertions */
import { describe, expect, it, vi } from 'vitest';
import { McpHandler } from './server.js';
import { allMcpTools, mcpTools, parseToolFilter, snakeName, terse, toCallInput, toolsContextCost } from './tools.js';

describe('vibem-mcp tools (task 144)', () => {
  it('one snake_case tool per owner/controller operation, without auth, tokens and secrets', () => {
    const tools = allMcpTools();
    const names = new Set(tools.map((t) => t.name));
    expect(names.has('create_task')).toBe(true);
    expect(names.has('patch_project_config')).toBe(true);
    expect(names.has('list_inbox')).toBe(true);
    expect(names.has('auth_login')).toBe(false);
    expect(names.has('create_token')).toBe(false);
    expect(names.has('put_secret')).toBe(false);
    expect(names.has('upload_artifact')).toBe(false);
    for (const t of tools) {
      expect(t.description.length).toBeLessThanOrEqual(160);
      expect(t.inputSchema.type).toBe('object');
    }
    expect(snakeName('getRunMonitor')).toBe('get_run_monitor');
    expect(terse('Start a run now (optionally forcing a mode)')).toBe('Start a run now');
  });

  it('input schema: path params required at the top level, query and body objects', () => {
    const t = allMcpTools().find((x) => x.name === 'create_task')!;
    expect(t.inputSchema.required).toEqual(expect.arrayContaining(['body']));
    const props = t.inputSchema.properties as Record<string, unknown>;
    expect(Object.keys(props)).toContain('body');
    const get = allMcpTools().find((x) => x.name === 'get_project')!;
    expect(get.inputSchema.required).toEqual(['id']);
    expect(toCallInput(get, { id: 'shop', extra: 1 })).toEqual({ params: { id: 'shop' } });
  });

  it('filters by group and tool name; reports the context cost', () => {
    const f = parseToolFilter('tasks, inbox,get_project');
    expect(f.groups).toEqual(['tasks', 'inbox']);
    expect(f.tools).toEqual(['get_project']);
    const tools = mcpTools(f);
    expect(new Set(tools.map((t) => t.group))).toEqual(new Set(['tasks', 'inbox', 'projects']));
    expect(toolsContextCost(tools)).toBeLessThan(toolsContextCost(allMcpTools()));
  });
});

describe('McpHandler (task 144)', () => {
  const rpc = (method: string, params?: object, id: number | undefined = 1) => ({
    jsonrpc: '2.0',
    ...(id !== undefined ? { id } : {}),
    method,
    ...(params ? { params } : {}),
  });

  it('initialize, list, call; notifications get no answer', async () => {
    const execute = vi.fn(async () => ({ id: 'T1', key: 'SHO-3' }));
    const h = new McpHandler({ execute, filter: { groups: ['tasks'] }, version: '1.2.3' });
    const init = (await h.handle(rpc('initialize', { protocolVersion: '2025-03-26' }))) as { result: any };
    expect(init.result).toMatchObject({
      protocolVersion: '2025-03-26',
      serverInfo: { name: 'vibem-mcp', version: '1.2.3' },
    });
    expect(await h.handle(rpc('notifications/initialized', undefined, undefined))).toBeNull();
    const list = (await h.handle(rpc('tools/list'))) as { result: { tools: { name: string }[] } };
    expect(list.result.tools.map((t) => t.name)).toContain('create_task');
    expect(list.result.tools.map((t) => t.name)).not.toContain('get_project');
    const call = (await h.handle(
      rpc('tools/call', { name: 'create_task', arguments: { id: 'shop', body: { title: 'x' } } }),
    )) as { result: any };
    expect(execute).toHaveBeenCalledWith('createTask', expect.objectContaining({ body: { title: 'x' } }));
    expect(call.result.content[0].text).toContain('SHO-3');
    expect(call.result.structuredContent).toEqual({ id: 'T1', key: 'SHO-3' });
  });

  it('API errors are tool errors; unknown tools and methods are JSON-RPC errors', async () => {
    const execute = vi.fn(async () => {
      throw Object.assign(new Error('scope does not allow this'), { status: 403, code: 'forbidden' });
    });
    const h = new McpHandler({ execute });
    const denied = (await h.handle(rpc('tools/call', { name: 'list_nodes', arguments: {} }))) as { result: any };
    expect(denied.result).toMatchObject({ isError: true });
    expect(denied.result.content[0].text).toBe('403 forbidden: scope does not allow this');
    expect(await h.handle(rpc('tools/call', { name: 'nope' }))).toMatchObject({ error: { code: -32602 } });
    expect(await h.handle(rpc('resources/list'))).toMatchObject({ error: { code: -32601 } });
    expect(await h.handle({ foo: 1 })).toMatchObject({ error: { code: -32600 } });
    const batch = await h.handle([rpc('ping', undefined, 7), rpc('notifications/x', undefined, undefined)]);
    expect(batch).toEqual([{ jsonrpc: '2.0', id: 7, result: {} }]);
  });
});
