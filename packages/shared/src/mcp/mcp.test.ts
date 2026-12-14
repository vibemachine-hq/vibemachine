// vibem-mcp tools and JSON-RPC handler (task 144).
/* eslint-disable @typescript-eslint/no-explicit-any -- JSON-RPC answers are inspected loosely in assertions */
import { describe, expect, it, vi } from 'vitest';
import { formatErrorDetails, MCP_INSTRUCTIONS, McpHandler } from './server.js';
import type { RouteDef } from '../api/route.js';
import { routes } from '../api/routes.js';
import {
  allMcpTools,
  MCP_TOOL_EXAMPLES,
  mcpCallerFromScope,
  mcpTools,
  parseToolFilter,
  snakeName,
  terse,
  toCallInput,
  toolsContextCost,
} from './tools.js';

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
      // The summary stays within 160 characters; the write tools' example call (VM-1770) comes on top.
      expect(t.description.split('. E.g. ')[0]!.length).toBeLessThanOrEqual(160);
      expect(t.inputSchema.type).toBe('object');
    }
    expect(snakeName('getRunMonitor')).toBe('get_run_monitor');
    expect(terse('Start a run now (optionally forcing a mode)')).toBe('Start a run now');
    // Parentheses inside the first sentence stay (task 352: accept_known_host was cut to 'Pin the pending').
    expect(allMcpTools().find((t) => t.name === 'accept_known_host')!.description).toBe(
      'Pin the pending (changed) host key of an SSH host',
    );
  });

  it('the write tools models guess most carry a minimal example call that the API accepts (VM-1770)', () => {
    const described = Object.fromEntries(
      Object.keys(MCP_TOOL_EXAMPLES).map((name) => [name, allMcpTools().find((t) => t.name === name)!.description]),
    );
    expect(described).toMatchSnapshot();
    for (const [name, example] of Object.entries(MCP_TOOL_EXAMPLES)) {
      const tool = allMcpTools().find((t) => t.name === name)!;
      const def = routes[tool.operationId] as RouteDef;
      // Every top-level argument is one the tool takes; the body passes the route's own schema where it has no
      // placeholder ULIDs (a placeholder only stands for an id).
      for (const k of Object.keys(example))
        expect(Object.keys(tool.inputSchema.properties as object), name).toContain(k);
      const body = JSON.stringify(example.body);
      if (!body.includes('ULID>')) expect(def.body!.safeParse(example.body).success, name).toBe(true);
      expect(tool.description.length, name).toBeLessThanOrEqual(360);
    }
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

  it('input schemas are compact: nullable as type arrays, no long-text limits, id patterns as words (VM-1919)', () => {
    const t = allMcpTools().find((x) => x.name === 'create_task')!;
    const body = (t.inputSchema.properties as any).body.properties;
    expect(body.milestone_id).toEqual({ type: ['string', 'null'], description: 'ULID' });
    expect(body.parent_id).toEqual({ type: ['string', 'null'], description: 'task key or ULID' });
    expect(body.depends_on.items).toEqual({ type: 'string', description: 'task key or ULID' });
    expect(body.description).toEqual({ type: 'string' });
    expect(body.title).toMatchObject({ maxLength: 200 });
    expect(body.run_profile.type).toEqual(['object', 'null']);
    const json = JSON.stringify(allMcpTools().map((x) => x.inputSchema));
    expect(json).not.toContain('"maxLength":65536');
    expect(json).not.toContain('"pattern":"^[0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{26}$"');
    expect(json).not.toMatch(/"anyOf":\[\{"type":"(string|object|integer|boolean)"[^{}]*\},\{"type":"null"\}\]/);
  });

  it('search has the duplicate-search options of GET /search: status, open, match, min_match (VM-891)', () => {
    const t = allMcpTools().find((x) => x.name === 'search')!;
    const query = (t.inputSchema.properties as Record<string, { properties?: Record<string, unknown> }>).query!;
    expect(Object.keys(query.properties ?? {})).toEqual(
      expect.arrayContaining(['q', 'types', 'project', 'status', 'open', 'match', 'min_match']),
    );
    expect(toCallInput(t, { query: { q: 'sync drops tracks', match: 'any', open: true } })).toEqual({
      query: { q: 'sync drops tracks', match: 'any', open: true },
    });
  });

  it('the master log and history are tools; a log follow never goes over MCP (VM-892)', () => {
    const tool = (name: string) => allMcpTools().find((x) => x.name === name);
    expect(tool('get_master_history')).toBeDefined();
    const logs = tool('get_system_logs')!;
    expect(logs.scopes).toEqual(['owner', 'global_controller']);
    expect(toCallInput(logs, { query: { tail: 50, level: 'warn', follow: 'true' } })).toEqual({
      query: { tail: 50, level: 'warn' },
    });
    expect(toCallInput(tool('get_node_logs')!, { id: 'pi5', query: { follow: 'true' } })).toEqual({
      params: { id: 'pi5' },
      query: {},
    });
  });

  it('request_controller takes a cause, explained in its schema, and list_inbox filters by it (VM-888)', () => {
    const tool = (name: string) => allMcpTools().find((x) => x.name === name)!;
    type Props = Record<string, { properties?: Record<string, { enum?: string[]; description?: string }> }>;
    const body = (tool('request_controller').inputSchema.properties as Props).body!;
    expect(body.properties?.cause).toMatchObject({
      enum: ['missing_right', 'platform', 'decision', 'config', 'other'],
      description: expect.stringMatching(/missing_right.*platform.*decision.*config.*default other/),
    });
    const query = (tool('list_inbox').inputSchema.properties as Props).query!;
    expect(query.properties?.cause?.enum).toContain('missing_right');
    expect(toCallInput(tool('request_controller'), { id: 'R1', body: { summary: 's', cause: 'platform' } })).toEqual({
      params: { id: 'R1' },
      body: { summary: 's', cause: 'platform' },
    });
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

describe('vibem-mcp scope filter (task 352)', () => {
  const names = (caller: Parameters<typeof mcpTools>[0]) => new Set(mcpTools(caller).map((t) => t.name));

  it('maps token scopes to caller kinds', () => {
    expect(mcpCallerFromScope('owner')).toBe('owner');
    expect(mcpCallerFromScope('controller:01PROJ')).toBe('controller');
    expect(mcpCallerFromScope('controller:global')).toBe('global_controller');
    expect(mcpCallerFromScope('run:01RUN')).toBe('run');
    expect(mcpCallerFromScope('node:n1')).toBeUndefined();
    expect(mcpCallerFromScope('join')).toBeUndefined();
    expect(mcpCallerFromScope(null)).toBeUndefined();
  });

  it('lists only the tools the caller kind may call', () => {
    const owner = names({ caller: 'owner' });
    const ctl = names({ caller: 'controller' });
    const global = names({ caller: 'global_controller' });
    const run = names({ caller: 'run' });
    expect(owner.has('accept_known_host')).toBe(true);
    expect(ctl.has('accept_known_host')).toBe(false);
    expect(global.has('accept_known_host')).toBe(false);
    expect(ctl.has('create_task')).toBe(true);
    // Global-controller-only operations: not for project controllers.
    expect(global.has('create_project')).toBe(true);
    expect(ctl.has('create_project')).toBe(false);
    expect(run.has('get_next_task')).toBe(true);
    // The atomic take (VM-1895) is a run's tool only.
    expect(run.has('take_next_task')).toBe(true);
    expect(ctl.has('take_next_task')).toBe(false);
    expect(run.size).toBeLessThan(ctl.size);
    expect(ctl.size).toBeLessThan(owner.size);
    // Combined with a group filter.
    const tasksCtl = mcpTools({ groups: ['tasks'], caller: 'run' });
    expect(tasksCtl.length).toBeGreaterThan(0);
    expect(tasksCtl.every((t) => t.group === 'tasks' && t.scopes.includes('run'))).toBe(true);
  });

  it('resolves the caller lazily once (stdio); a failed lookup lists everything', async () => {
    const resolveCaller = vi.fn(async () => 'controller' as const);
    const h = new McpHandler({ execute: vi.fn(), resolveCaller });
    expect(resolveCaller).not.toHaveBeenCalled();
    const list = (await h.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })) as any;
    const listed = list.result.tools.map((t: { name: string }) => t.name);
    expect(listed).not.toContain('accept_known_host');
    expect(listed).toContain('create_task');
    const call = (await h.handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'accept_known_host', arguments: {} },
    })) as any;
    expect(call.error.code).toBe(-32602);
    expect(resolveCaller).toHaveBeenCalledTimes(1);
    const broken = new McpHandler({
      execute: vi.fn(),
      resolveCaller: async () => {
        throw new Error('master unreachable');
      },
    });
    expect((await broken.tools()).length).toBe(allMcpTools().length);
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

  it('create_task and a type-changing update_task say which run mode takes the type (VM-1618)', async () => {
    const task_types = { research: { write_paths: ['docs/proposals/**', 'docs/research/**'] } };
    const task = { id: 'T1', key: 'SHO-3', project_id: 'P1', type: 'research', title: 'Audit and remove leftovers' };
    const execute = vi.fn(async (op: string) => (op === 'getProjectConfig' ? { effective: { task_types } } : task));
    const h = new McpHandler({ execute, filter: { groups: ['tasks'] } });
    const call = async (name: string, args: object) =>
      ((await h.handle(rpc('tools/call', { name, arguments: args }))) as { result: any }).result;
    const created = await call('create_task', { id: 'shop', body: { title: task.title, type: 'research' } });
    expect(created.content[1].text).toMatch(
      /^mode: research → dev run \(research rules\): writes only docs\/proposals\/\*\*, docs\/research\/\*\*\nhint: a research task goes to a dev run of research work/,
    );
    expect(created.structuredContent).toEqual(task);
    expect(execute).toHaveBeenCalledWith('getProjectConfig', { params: { id: 'P1' }, query: { effective: '1' } });
    // An update without a type change says nothing more; a failing config read drops the line, not the call.
    expect((await call('update_task', { id: 'SHO-3', body: { title: 'x' } })).content).toHaveLength(1);
    execute.mockImplementation(async (op: string) => {
      if (op === 'getProjectConfig') throw Object.assign(new Error('no'), { status: 403 });
      return task;
    });
    const retyped = await call('update_task', { id: 'SHO-3', body: { type: 'research' } });
    expect(retyped.isError).toBeUndefined();
    expect(retyped.content).toHaveLength(1);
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

describe('vibem-mcp error details (task 351)', () => {
  it('formats validation issues and other details compactly', () => {
    expect(
      formatErrorDetails([
        { path: 'body.title', message: 'Invalid input: expected string, received undefined' },
        { path: ['body', 'runs.max_parallel'], message: 'unknown key' },
      ]),
    ).toBe('body.title: expected string, received undefined; body.runs.max_parallel: unknown key');
    expect(formatErrorDetails({ key: 'SM-9' })).toBe('{"key":"SM-9"}');
    expect(formatErrorDetails({})).toBe('');
    expect(formatErrorDetails(undefined)).toBe('');
    expect(formatErrorDetails('x'.repeat(2000)).length).toBe(600);
  });

  it('tool errors carry the details in the text and as structuredContent', async () => {
    const details = [{ path: 'body.title', message: 'Invalid input: expected string, received undefined' }];
    const execute = vi.fn(async () => {
      throw Object.assign(new Error('invalid request body'), { status: 400, code: 'validation_failed', details });
    });
    const h = new McpHandler({ execute });
    const res = (await h.handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'create_task', arguments: { id: 'shop', body: {} } },
    })) as any;
    expect(res.result.isError).toBe(true);
    expect(res.result.content[0].text).toBe(
      '400 validation_failed: invalid request body — body.title: expected string, received undefined',
    );
    expect(res.result.structuredContent.error).toEqual({
      status: 400,
      code: 'validation_failed',
      message: 'invalid request body',
      details,
    });
  });
});

describe('push on demand over MCP (VM-154)', () => {
  it("the run modes' default allowlist gives runs push_run (POST /runs/:id/push) next to their groups", async () => {
    const { mcpTools, parseToolFilter } = await import('./tools.js');
    const { DEFAULT_CONFIG } = await import('../config/index.js');
    const tools = mcpTools(parseToolFilter(DEFAULT_CONFIG.vibem_mcp.tools.dev.join(',')));
    const push = tools.find((t) => t.name === 'push_run');
    expect(push).toMatchObject({ operationId: 'pushRun', group: 'runs' });
    expect(push!.scopes).toContain('run');
    // Only that one tool of the runs group.
    expect(tools.filter((t) => t.group === 'runs').map((t) => t.name)).toEqual(['push_run']);
  });
});

describe('controllers get a small default MCP set (task VM-854)', () => {
  it('controllers, chats and the global controller get the structured writes only; every name is a tool', async () => {
    const { mcpTools, parseToolFilter } = await import('./tools.js');
    const { DEFAULT_CONFIG, CONTROLLER_MCP_TOOLS } = await import('../config/index.js');
    const tools = DEFAULT_CONFIG.vibem_mcp.tools;
    for (const mode of ['controller', 'global_controller'] as const) {
      const names = mcpTools(parseToolFilter(tools[mode].join(','))).map((t) => t.name);
      expect(names.sort(), mode).toEqual([...CONTROLLER_MCP_TOOLS].sort());
      for (const caller of ['controller', 'global_controller'] as const) {
        const allowed = mcpTools({ ...parseToolFilter(tools[mode].join(',')), caller }).map((t) => t.name);
        expect(allowed.sort(), `${mode} as ${caller}`).toEqual([...CONTROLLER_MCP_TOOLS].sort());
      }
    }
    // Chats hold a run token (VM-813): their default names only tools a run token may call, and all of them stay.
    const { CHAT_MCP_TOOLS } = await import('../config/index.js');
    const chat = mcpTools(parseToolFilter(tools.chat.join(','))).map((t) => t.name);
    expect(chat.sort()).toEqual([...CHAT_MCP_TOOLS].sort());
    expect(
      mcpTools({ ...parseToolFilter(tools.chat.join(',')), caller: 'run' })
        .map((t) => t.name)
        .sort(),
    ).toEqual([...CHAT_MCP_TOOLS].sort());
    // Pause points and the rest are CLI commands now (`vibem pause-point add|ls|rm`); work runs keep their groups.
    expect(mcpTools(parseToolFilter(tools.controller.join(','))).map((t) => t.name)).not.toContain('list_pause_points');
    expect(mcpTools(parseToolFilter(tools.dev.join(','))).length).toBeGreaterThan(CONTROLLER_MCP_TOOLS.length);
  });
});

describe('vibem-mcp for controllers (VM-812)', () => {
  it('server instructions fit the 4096-character limit and name only tools that exist', async () => {
    expect(MCP_INSTRUCTIONS.length).toBeLessThanOrEqual(4096);
    const all = new Set(allMcpTools().map((t) => t.name));
    const named = [...MCP_INSTRUCTIONS.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)]
      .map((m) => m[0])
      .filter((w) => !['vibem_mcp', 'timeout_s', 'confirmation_required', 'snake_case'].includes(w));
    expect(named.length).toBeGreaterThan(10);
    expect(named.filter((n) => !all.has(n))).toEqual([]);
    const h = new McpHandler({ execute: vi.fn() });
    const init = (await h.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })) as any;
    expect(init.result.instructions).toBe(MCP_INSTRUCTIONS);
  });

  it('a resolved caller with allow_all / danger mode lists the tools they open', async () => {
    const names = async (resolved: any) => {
      const h = new McpHandler({ execute: vi.fn(), resolveCaller: async () => resolved });
      return new Set((await h.tools()).map((t) => t.name));
    };
    expect((await names('global_controller')).has('list_known_hosts')).toBe(false);
    expect((await names({ caller: 'global_controller' })).has('list_known_hosts')).toBe(false);
    expect((await names({ caller: 'global_controller', allowAll: true })).has('list_known_hosts')).toBe(true);
    expect((await names({ caller: 'controller', allowAll: true })).has('list_tokens')).toBe(false);
  });
});
