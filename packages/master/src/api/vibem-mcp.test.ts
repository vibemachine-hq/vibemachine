// vibem-mcp over Streamable HTTP and stdio (task 144): a client lists tools, creates/updates a task and sets config
/* eslint-disable @typescript-eslint/no-explicit-any -- JSON-RPC answers are inspected loosely in assertions */
// within its scope; an out-of-scope call is refused by the API's own rules; anonymous callers get 401.
import { PassThrough } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runStdioMcp } from '../../../cli/src/mcp.js';
import { memoryDb } from '../../test/db.js';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { FakeGitProvider } from '../git/index.js';

let mdb: MasterDatabase;
let app: FastifyInstance;
let owner: string;
let ctlShop: string;
let ctlOther: string;
let nodeToken: string;
let shopId: string;

beforeEach(async () => {
  mdb = memoryDb();
  const tokens = new TokenService({ repos: mdb.repos });
  owner = tokens.create({ scope: 'owner' }).secret;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db: mdb,
    tokens,
    git: new FakeGitProvider('vibem'),
  });
  const shop = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const other = mdb.repos.projects.create({ slug: 'other', name: 'Other' });
  shopId = shop.id;
  ctlShop = tokens.create({ scope: `controller:${shop.id}` }).secret;
  ctlOther = tokens.create({ scope: `controller:${other.id}` }).secret;
  const node = mdb.repos.nodes.create({ name: 'n1', url: 'http://n1', arch: 'arm64' } as never);
  nodeToken = tokens.create({ scope: `node:${node.id}` }).secret;
});
afterEach(async () => {
  await app.close();
  mdb.close();
});

let seq = 0;
const rpc = async (method: string, params: object | undefined, bearer?: string) => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/vibem-mcp',
    headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    payload: { jsonrpc: '2.0', id: ++seq, method, ...(params ? { params } : {}) },
  });
  return { status: res.statusCode, body: res.body ? (res.json() as any) : null };
};
const call = (name: string, args: object, bearer: string) => rpc('tools/call', { name, arguments: args }, bearer);

describe('vibem-mcp over HTTP (task 144)', () => {
  it('owner token: initialize, list, create + update a task, set config', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18' }, owner);
    expect(init.body.result.serverInfo.name).toBe('vibem-mcp');
    const list = await rpc('tools/list', undefined, owner);
    const names = list.body.result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(expect.arrayContaining(['create_task', 'update_task', 'patch_project_config']));
    const created = await call('create_task', { id: 'shop', body: { title: 'From MCP' } }, owner);
    expect(created.body.result.isError).toBeUndefined();
    const task = created.body.result.structuredContent;
    expect(task).toMatchObject({ title: 'From MCP', key: 'SHO-1' });
    const updated = await call('update_task', { id: task.key, body: { priority: 0 } }, owner);
    expect(updated.body.result.structuredContent).toMatchObject({ priority: 0 });
    const cfg = await call(
      'patch_project_config',
      { id: 'shop', body: { schedule: { timezone: 'Europe/Lisbon' } } },
      owner,
    );
    expect(cfg.body.result.isError).toBeUndefined();
    expect(mdb.repos.tasks.list(shopId).map((t) => t.title)).toEqual(['From MCP']);
  });

  it('a project controller acts in its project only; anonymous callers get 401; notifications 202', async () => {
    const own = await call('create_task', { id: 'shop', body: { title: 'ctl task' } }, ctlShop);
    expect(own.body.result.isError).toBeUndefined();
    const foreign = await call('create_task', { id: 'shop', body: { title: 'nope' } }, ctlOther);
    expect(foreign.body.result.isError).toBe(true);
    expect(foreign.body.result.content[0].text).toMatch(/^40[34] /);
    expect((await rpc('tools/list', undefined)).status).toBe(401);
    const note = await app.inject({
      method: 'POST',
      url: '/api/v1/vibem-mcp',
      headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    expect(note.statusCode).toBe(202);
    expect((await app.inject({ method: 'GET', url: '/api/v1/vibem-mcp' })).statusCode).toBe(405);
  });
});

describe('vibem-mcp task edits by controllers (task VM-344)', () => {
  it('update_task takes status + reason; the controller sees delete_artifact', async () => {
    const created = await call('create_task', { id: 'shop', body: { title: 'Relayed', source: 'owner' } }, ctlShop);
    const key = created.body.result.structuredContent.key as string;
    expect(created.body.result.structuredContent.source).toBe('owner');
    // VM-1770: the history says who relayed the owner's request; the actor stays the controller.
    const [event] = mdb.repos.events.list({ types: ['task.created'] });
    expect(event).toMatchObject({ actor: `controller:${shopId}` });
    expect(event!.summary).toBe(`${key} created (owner request relayed by controller:${shopId}): Relayed`);
    const tools = (await rpc('tools/list', undefined, ctlShop)).body.result.tools as any[];
    const update = tools.find((t) => t.name === 'update_task');
    expect(Object.keys(update.inputSchema.properties.body.properties)).toEqual(
      expect.arrayContaining(['status', 'reason', 'source', 'attempts']),
    );
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['delete_artifact', 'list_task_attachments']));
    const short = await call('update_task', { id: key, body: { status: 'backlog', reason: 'later' } }, ctlShop);
    expect(short.body.result.isError).toBe(true);
    const moved = await call(
      'update_task',
      { id: key, body: { status: 'backlog', reason: 'parked until the owner decides' } },
      ctlShop,
    );
    expect(moved.body.result.structuredContent).toMatchObject({ status: 'backlog' });
  });
});

describe('vibem-mcp write errors and examples (VM-1770)', () => {
  it('a guessed body gets the exact path, the expected type and the allowed keys; the tool shows an example', async () => {
    const tools = (await rpc('tools/list', undefined, ctlShop)).body.result.tools as any[];
    expect(tools.find((t) => t.name === 'create_task').description).toContain('E.g. {"id":"<project>","body":{"title"');
    const bad = await call('create_task', { id: 'shop', body: { name: 'Fix login' } }, ctlShop);
    expect(bad.body.result.isError).toBe(true);
    const text = bad.body.result.content[0].text as string;
    expect(text).toContain('400 validation_failed');
    expect(text).toContain('body.title: required (expected string)');
    expect(text).toMatch(/body: unknown key "name"; allowed: title, description,/);
  });
});

describe('vibem-mcp task run profiles (VM-1910)', () => {
  it('create_task and update_task take run_profile; validation errors name the path', async () => {
    mdb.repos.accounts.create({ name: 'claude-max', provider: 'claude', kind: 'subscription' } as never);
    const tools = (await rpc('tools/list', undefined, ctlShop)).body.result.tools as {
      name: string;
      inputSchema: any;
    }[];
    const create = tools.find((t) => t.name === 'create_task')!;
    expect(JSON.stringify(create.inputSchema)).toContain('run_profile');
    const created = await call(
      'create_task',
      { id: 'shop', body: { title: 'Profiled', run_profile: { account: 'claude-max', effort: 'high' } } },
      ctlShop,
    );
    expect(created.body.result.isError, JSON.stringify(created.body)).toBeUndefined();
    const task = created.body.result.structuredContent;
    expect(task.run_profile).toEqual({ account: 'claude-max', effort: 'high', allow_fallback: false });
    const updated = await call(
      'update_task',
      { id: task.key, body: { run_profile: { account: 'provider:codex', allow_fallback: true } } },
      ctlShop,
    );
    expect(updated.body.result.structuredContent.run_profile).toEqual({
      account: 'provider:codex',
      allow_fallback: true,
    });
    const cleared = await call('update_task', { id: task.key, body: { run_profile: null } }, ctlShop);
    expect(cleared.body.result.structuredContent.run_profile).toBeNull();
    const bad = await call(
      'update_task',
      { id: task.key, body: { run_profile: { account: 'claude-max', model: 'gpt-5.5' } } },
      ctlShop,
    );
    expect(bad.body.result.isError).toBe(true);
    expect(bad.body.result.content[0].text).toMatch(
      /^400 validation_failed: .* — body\.run_profile\.model: gpt-5\.5 is a Codex model; claude-max runs Claude/,
    );
    const unknown = await call('update_task', { id: task.key, body: { run_profile: { account: 'nobody' } } }, ctlShop);
    expect(unknown.body.result.content[0].text).toMatch(/body\.run_profile\.account: no account named nobody/);
  });
});

describe('vibem-mcp tools/list by scope (task 352)', () => {
  it('owner sees owner-only tools, a controller does not; node tokens are refused', async () => {
    const listOf = async (bearer: string) =>
      new Set<string>((await rpc('tools/list', undefined, bearer)).body.result.tools.map((t: any) => t.name));
    const own = await listOf(owner);
    const ctl = await listOf(ctlShop);
    expect(own.has('accept_known_host')).toBe(true);
    expect(ctl.has('accept_known_host')).toBe(false);
    expect(ctl.has('create_task')).toBe(true);
    expect(ctl.size).toBeLessThan(own.size);
    // Hidden tools are unknown to the session (the API would refuse them anyway).
    expect((await call('accept_known_host', { host: 'x' }, ctlShop)).body.error.code).toBe(-32602);
    expect((await rpc('tools/list', undefined, nodeToken)).status).toBe(403);
  });
});

describe('vibem-mcp errors (task 351)', () => {
  it('validation details reach the model; a body that is not JSON is a JSON-RPC parse error', async () => {
    const bad = await call('create_task', { id: 'shop', body: {} }, owner);
    expect(bad.body.result.isError).toBe(true);
    expect(bad.body.result.content[0].text).toMatch(/^400 validation_failed: .* — body\.title: /);
    const cfg = await call('patch_project_config', { id: 'shop', body: { 'runs.max_parallel': 2 } }, owner);
    expect(cfg.body.result.content[0].text).toMatch(/runs\.max_parallel/);
    const garbage = await app.inject({
      method: 'POST',
      url: '/api/v1/vibem-mcp',
      headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
      payload: '{"jsonrpc": "2.0", "id": 1,',
    });
    expect(garbage.statusCode).toBe(200);
    expect(garbage.json()).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    // Still authenticated first.
    const anon = await app.inject({
      method: 'POST',
      url: '/api/v1/vibem-mcp',
      headers: { 'content-type': 'application/json' },
      payload: 'nope',
    });
    expect(anon.statusCode).toBe(401);
    // Other routes keep the normal JSON parser.
    const rest = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
      payload: '{',
    });
    expect(rest.statusCode).toBe(400);
  });
});

describe('vibem-mcp over stdio (task 144)', () => {
  it('speaks newline-delimited JSON-RPC with the token from the environment', async () => {
    const input = new PassThrough();
    const out: string[] = [];
    const fetch = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
      const res = await app.inject({
        method: init.method as 'GET',
        url: new URL(url).pathname + new URL(url).search,
        headers: init.headers,
        ...(init.body !== undefined ? { payload: init.body } : {}),
      });
      return { status: res.statusCode, ok: res.statusCode < 400, statusText: '', text: async () => res.body };
    };
    const io = {
      out: () => undefined,
      err: () => undefined,
      env: { VIBEM_API: 'http://master.test', VIBEM_TOKEN: ctlShop, VIBEM_MCP_TOOLS: 'tasks', HOME: '/nonexistent' },
      readStdin: async () => '',
      readFile: async () => {
        throw new Error('no file');
      },
      writeFile: async () => undefined,
      fetch,
      hostname: () => 'test',
    };
    const done = runStdioMcp(io as never, input, (s) => out.push(s));
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'create_task', arguments: { id: 'shop', body: { title: 'via stdio' } } } })}\n`,
    );
    input.write('not json\n');
    input.end();
    await done;
    const msgs = out.map((l) => JSON.parse(l));
    const list = msgs.find((m) => m.id === 1);
    expect(list.result.tools.every((t: { name: string }) => !t.name.startsWith('get_project'))).toBe(true);
    // Scope filter via GET /auth/me (task 352): the run-only add_assumption is not listed to the controller.
    const listed = list.result.tools.map((t: { name: string }) => t.name);
    expect(listed).toContain('create_task');
    expect(listed).not.toContain('add_assumption');
    expect(msgs.find((m) => m.id === 2).result.structuredContent).toMatchObject({ title: 'via stdio' });
    expect(msgs.find((m) => m.error?.code === -32700)).toBeTruthy();
  });
});

describe('vibem-mcp create_memory (task VM-1765)', () => {
  it('a decision answers with the similar current decisions; supersedes takes the chosen ones', async () => {
    const add = async (body: object) =>
      (await call('create_memory', { id: 'shop', body }, ctlShop)).body.result.structuredContent;
    const a = await add({ kind: 'decision', title: 'Checkout uses Stripe only' });
    const b = await add({ kind: 'decision', title: 'Checkout without guest accounts' });
    await add({ kind: 'decision', title: 'Dark mode default' });
    const tools = (await rpc('tools/list', undefined, ctlShop)).body.result.tools as any[];
    const create = tools.find((t) => t.name === 'create_memory');
    expect(create.inputSchema.properties.body.properties).toHaveProperty('supersedes');
    expect(tools.map((t) => t.name)).toContain('similar_memory');
    const created = await add({ kind: 'decision', title: 'Checkout through Stripe and PayPal' });
    expect(created.similar.map((s: { id: string }) => s.id)).toEqual([a.id, b.id]);
    const next = await add({ kind: 'decision', title: 'Checkout through PayPal', supersedes: [a.id, created.id] });
    expect(next.similar.map((s: { id: string }) => s.id)).toEqual([b.id]);
    expect(mdb.repos.memory.get(a.id)?.superseded_by).toBe(next.id);
    expect(mdb.repos.memory.get(created.id)?.superseded_by).toBe(next.id);
  });
});
