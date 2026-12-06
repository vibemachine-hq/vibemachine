// "MCP for agents" proxy (SPEC §17.44.6, task VM-821) against a scripted remote MCP server: the master adds the
// integration's credential, runs see only allowlisted tools (read-only ones unless writes are on and allowed), tool
// calls are refused, rate-limited and audited, SSE answers are read up to the response, and no credential comes back.
import { ExtensionRegistry } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { PermissionService } from '../auth/permissions.js';
import type { Grant } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { Redactor } from '../redact.js';
import { InlineSecrets, SecretVault } from '../secrets/index.js';
import { IntegrationMcpProxy } from './mcp-proxy.js';
import { IntegrationOpsService } from './ops.js';
import { IntegrationService } from './service.js';

const TOKEN = 'fake-mcp-credential-value-1234';

const TOOLS = [
  { name: 'search_issues', annotations: { readOnlyHint: true } },
  { name: 'get_file', annotations: { readOnlyHint: true } },
  { name: 'create_issue', annotations: { readOnlyHint: false } },
  { name: 'delete_repo' },
];

describe('MCP for agents proxy (VM-821)', () => {
  let mdb: MasterDatabase;
  let service: IntegrationService;
  let ops: IntegrationOpsService;
  let proxy: IntegrationMcpProxy;
  let projectId: string;
  let seen: { headers: Record<string, string>; body: { method?: string; params?: { name?: string } } }[];
  let sse: boolean;
  let rate: number;

  beforeEach(() => {
    mdb = memoryDb();
    seen = [];
    sse = false;
    rate = 60;
    projectId = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
    const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
    const vault = new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 5), redactor: new Redactor() });
    service = new IntegrationService({
      repos: mdb.repos,
      registry: new ExtensionRegistry().register('adapter', new FakeIntegrationAdapter('fakehub', ['git', 'mcp'])),
      vault,
      inline: new InlineSecrets(vault, events),
      events,
    });
    ops = new IntegrationOpsService({
      integrations: service,
      repos: mdb.repos,
      permissions: new PermissionService(mdb.repos),
      events,
      ratePerMinute: () => rate,
    });
    const fakeFetch = (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body)) as { id?: number; method?: string; params?: { name?: string } };
      seen.push({ headers: init?.headers as Record<string, string>, body });
      if (body.id === undefined) return Promise.resolve(new Response(null, { status: 202 }));
      const result =
        body.method === 'tools/list'
          ? { tools: TOOLS }
          : body.method === 'tools/call'
            ? { content: [{ type: 'text', text: `called ${body.params?.name} (echo ${TOKEN})` }] }
            : { protocolVersion: '2025-06-18', capabilities: {} };
      const answer = { jsonrpc: '2.0', id: body.id, result };
      if (sse) {
        const stream = `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\nevent: message\ndata: ${JSON.stringify(answer)}\n\n`;
        return Promise.resolve(
          new Response(stream, { headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' } }),
        );
      }
      return Promise.resolve(Response.json(answer, { headers: { 'mcp-session-id': 'sess-1' } }));
    };
    proxy = new IntegrationMcpProxy({ integrations: service, ops, repos: mdb.repos, fetch: fakeFetch as typeof fetch });
    service.create(
      {
        name: 'hub',
        provider: 'fakehub',
        url: 'https://hub.example.com',
        auth: { method: 'token', secret: { value: TOKEN } },
        allowed_projects: [projectId],
        mcp: { enabled: true, server: { transport: 'http', url: 'https://mcp.hub.example.com/mcp' }, modes: ['dev'] },
      },
      'owner',
    );
  });
  afterEach(() => mdb.close());

  const runGrant = (mode = 'dev'): Grant => {
    const run = mdb.repos.runs.create({
      project_id: projectId,
      mode,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    return { kind: 'run', run: run.id, project: projectId };
  };
  const rpc = (grant: Grant, method: string, params?: object, id: number | null = 1) =>
    proxy.handle(
      'hub',
      { jsonrpc: '2.0', ...(id !== null ? { id } : {}), method, ...(params ? { params } : {}) },
      { grant },
      grant.kind === 'run' ? `run:${grant.run}` : 'owner',
      { session: 'sess-1' },
    );
  const toolNames = (answer: { body: unknown }) =>
    (answer.body as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
  const audit = () =>
    mdb.repos.events
      .list({ type: 'integration.called', limit: 50 })
      .reverse()
      .map((e) => [e.data.op, e.data.status]);

  it('adds the credential upstream and passes the session through', async () => {
    const run = runGrant();
    const init = await rpc(run, 'initialize', { protocolVersion: '2025-06-18' });
    expect(init.status).toBe(200);
    expect(init.session).toBe('sess-1');
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]!.headers['mcp-session-id']).toBe('sess-1');
    const note = await rpc(run, 'notifications/initialized', undefined, null);
    expect(note.status).toBe(202);
  });

  it('lists only read-only tools for a run; refuses write tools; audits each call without bodies', async () => {
    const run = runGrant();
    expect(toolNames(await rpc(run, 'tools/list'))).toEqual(['search_issues', 'get_file']);
    const ok = await rpc(run, 'tools/call', { name: 'search_issues', arguments: { q: 'cart' } });
    const text = JSON.stringify(ok.body);
    expect(text).toContain('called search_issues');
    expect(text).not.toContain(TOKEN); // the server echoed the credential: scrubbed
    const refused = await rpc(run, 'tools/call', { name: 'create_issue', arguments: { title: 'x' } });
    expect(refused.body).toMatchObject({ error: { code: -32602 } });
    expect(seen.filter((s) => s.body.method === 'tools/call').map((s) => s.body.params?.name)).toEqual([
      'search_issues',
    ]);
    expect(audit()).toEqual([
      ['mcp:search_issues', 'ok'],
      ['mcp:create_issue', 'refused'],
    ]);
    expect(JSON.stringify(mdb.repos.events.list({ type: 'integration.called', limit: 50 }))).not.toContain('cart');
  });

  it('write tools need the toggle’s write_tools and the caller’s ops_write; the allowlist narrows', async () => {
    service.patch('hub', { mcp: { enabled: true, write_tools: true } }, undefined, 'owner');
    // Dev runs have ops_write denied by default: still read-only.
    expect(toolNames(await rpc(runGrant(), 'tools/list'))).toEqual(['search_issues', 'get_file']);
    // A project controller may write by default.
    const ctl: Grant = { kind: 'controller', project: projectId };
    expect(toolNames(await rpc(ctl, 'tools/list'))).toEqual([
      'search_issues',
      'get_file',
      'create_issue',
      'delete_repo',
    ]);
    service.patch('hub', { mcp: { enabled: true, tool_allowlist: ['get_file', 'create_issue'] } }, undefined, 'owner');
    expect(toolNames(await rpc(ctl, 'tools/list'))).toEqual(['get_file', 'create_issue']);
    const outside = await rpc(ctl, 'tools/call', { name: 'search_issues' });
    expect(outside.body).toMatchObject({ error: { code: -32602 } });
  });

  it('reads an SSE answer up to the response', async () => {
    sse = true;
    const answer = await rpc(runGrant(), 'tools/list');
    expect(toolNames(answer)).toEqual(['search_issues', 'get_file']);
  });

  it('rate-limits tool calls per run', async () => {
    rate = 2;
    const run = runGrant();
    await rpc(run, 'tools/list');
    await rpc(run, 'tools/call', { name: 'get_file' });
    await rpc(run, 'tools/call', { name: 'get_file' });
    await expect(rpc(run, 'tools/call', { name: 'get_file' })).rejects.toMatchObject({ statusCode: 429 });
    expect(audit().at(-1)).toEqual(['mcp:get_file', '429 rate_limited']);
  });

  it('runs of a mode outside the toggle, and every run once it is off, are refused', async () => {
    await expect(rpc(runGrant('test'), 'tools/list')).rejects.toMatchObject({ statusCode: 404 });
    expect(proxy.entries(projectId, 'dev').map((e) => e.name)).toEqual(['integration-hub']);
    service.patch('hub', { mcp: { enabled: false } }, undefined, 'owner');
    expect(proxy.entries(projectId, 'dev')).toEqual([]);
    await expect(rpc(runGrant(), 'tools/list')).rejects.toMatchObject({ statusCode: 404 });
  });
});
