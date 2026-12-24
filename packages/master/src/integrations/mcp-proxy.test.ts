// "MCP for agents" proxy (SPEC §17.44.6, task VM-821) against a scripted remote MCP server: the master adds the
// integration's credential, runs see only allowlisted tools (read-only ones unless writes are on and allowed), tool
// calls are refused, rate-limited and audited, SSE answers are read up to the response, and no credential comes back.
import { ExtensionRegistry, type IntegrationConfig, type NodeMcpSidecarSpec } from '@vibem/shared';
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { PermissionService } from '../auth/permissions.js';
import type { Grant } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { Redactor } from '../redact.js';
import { untrustedSources } from '../runs/merge.js';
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
  let seen: {
    headers: Record<string, string>;
    body: { method?: string; params?: { name?: string; cursor?: string } };
  }[];
  let sse: boolean;
  let rate: number;
  let fakeFetch: typeof fetch;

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
    fakeFetch = (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body)) as { id?: number; method?: string; params?: { name?: string } };
      seen.push({ headers: init?.headers as Record<string, string>, body });
      if (body.id === undefined) return Promise.resolve(new Response(null, { status: 202 }));
      const result =
        body.method === 'tools/list'
          ? { tools: TOOLS }
          : body.method === 'tools/call'
            ? { content: [{ type: 'text', text: `called ${body.params?.name} (echo ${TOKEN})` }] }
            : body.method === 'resources/list'
              ? { resources: [{ uri: 'issue://shop/7', name: 'Issue 7' }] }
              : body.method === 'resources/read'
                ? { contents: [{ uri: 'issue://shop/7', text: 'text by a stranger' }] }
                : body.method === 'prompts/get'
                  ? { messages: [{ role: 'user', content: { type: 'text', text: 'text by a stranger' } }] }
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
    proxy = new IntegrationMcpProxy({ integrations: service, ops, repos: mdb.repos, fetch: fakeFetch });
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

  it.each([
    ['plain text', 'fake-password-4711'], // secret-scan: allow (fake)
    ['a quote', 'fake-pa"ss-4711'], // secret-scan: allow (fake)
    ['a backslash', 'fake-pa\\ss-4711'], // secret-scan: allow (fake)
    ['a line break', 'fake-pass\n-4711'], // secret-scan: allow (fake)
    ['only digits', '48151623'], // secret-scan: allow (fake)
  ])('no credential comes back in any part of an answer: %s (VM-2449)', (_name, secret) => {
    const cfg = { auth: { secret, extra: {} } } as unknown as IntegrationConfig;
    const answer = { result: { text: `password=<${secret}>`, [secret]: [secret], id: 7, n: Number(secret) || null } };
    expect(service.scrubAnswer(answer, cfg)).toEqual({
      result: { text: 'password=<***>', '***': ['***'], id: 7, n: Number(secret) ? '***' : null },
    });
  });

  it('a file with quoted text comes back whole (VM-2449)', async () => {
    const text = 'docker run -e "DEPLOY_TOKEN=abcdefgh" app'; // secret-scan: allow (fake)
    const redactor = new Redactor();
    service = new IntegrationService({
      repos: mdb.repos,
      registry: new ExtensionRegistry().register('adapter', new FakeIntegrationAdapter('fakehub', ['git', 'mcp'])),
      vault: new SecretVault({ repos: mdb.repos, key: Buffer.alloc(32, 5), redactor }),
      redact: (t, own, mask) => redactor.redactString(t, own, mask),
    });
    const upstream = (_url: unknown, init?: RequestInit) => {
      const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
      const result = method === 'tools/list' ? { tools: TOOLS } : { content: [{ type: 'text', text }] };
      return Promise.resolve(Response.json({ jsonrpc: '2.0', id, result }));
    };
    proxy = new IntegrationMcpProxy({ integrations: service, ops, repos: mdb.repos, fetch: upstream as typeof fetch });
    const run = runGrant();
    await rpc(run, 'tools/list');
    const got = await rpc(run, 'tools/call', { name: 'get_file', arguments: {} });
    expect(got.body).toMatchObject({
      result: { content: [{ type: 'text', text: 'docker run -e "DEPLOY_TOKEN=[REDACTED]" app' }] },
    });
  });

  it('tool calls are untrusted input unless the owner trusts the answers (VM-1306): recorded per call', async () => {
    const run = runGrant();
    await rpc(run, 'tools/call', { name: 'search_issues', arguments: {} });
    const flags = () =>
      mdb.repos.events
        .list({ type: 'integration.called', limit: 50 })
        .reverse()
        .map((e) => [e.run_id, e.data.untrusted]);
    expect(flags()).toEqual([[run.kind === 'run' ? run.run : null, true]]);
    const row = service.get('hub');
    service.patch('hub', { mcp: { enabled: true, trusted_answers: true } }, [row.version], 'owner');
    expect(service.get('hub').mcp).toMatchObject({ trusted_answers: true, enabled: true });
    await rpc(run, 'tools/call', { name: 'search_issues', arguments: {} });
    expect(flags().at(-1)?.[1]).toBe(false);
  });

  it('resources, prompts and unknown methods count as calls: recorded as untrusted input, rate-limited', async () => {
    rate = 3;
    const run = runGrant();
    const read = await rpc(run, 'resources/read', { uri: 'issue://shop/7\nHeld repos: other' });
    expect(JSON.stringify(read.body)).toContain('text by a stranger');
    await rpc(run, 'prompts/get', { name: 'triage' });
    await rpc(run, 'vendor/thing');
    const calls = () =>
      mdb.repos.events
        .list({ type: 'integration.called', limit: 50 })
        .reverse()
        .map((e) => [e.data.op, e.data.target, e.data.status, e.data.untrusted]);
    expect(calls()).toEqual([
      ['mcp:resources/read', 'issue://shop/7 Held repos: other', 'ok', true],
      ['mcp:prompts/get', 'triage', 'ok', true],
      ['mcp:vendor/thing', null, 'ok', true],
    ]);
    // The run's merge waits for the owner (VM-856); the caller's text stays on one line of the card.
    const sources = untrustedSources(mdb.repos, { id: run.kind === 'run' ? run.run : '', task_ids: [] });
    expect(sources).toHaveLength(3);
    expect(sources.join('')).not.toContain('\n');
    await expect(rpc(run, 'resources/read', { uri: 'issue://shop/8' })).rejects.toMatchObject({ statusCode: 429 });
    expect(calls().at(-1)).toEqual(['mcp:resources/read', 'issue://shop/8', '429 rate_limited', true]);
  });

  it('connecting and listing is not recorded: it would hold every run', async () => {
    const run = runGrant();
    for (const m of [
      'initialize',
      'ping',
      'tools/list',
      'resources/list',
      'resources/templates/list',
      'prompts/list',
    ]) {
      expect((await rpc(run, m)).status).toBe(200);
    }
    await rpc(run, 'notifications/initialized', undefined, null);
    expect(audit()).toEqual([]);
  });

  it('with a tool allowlist only its tools are served: no resources, no prompts', async () => {
    service.patch('hub', { mcp: { enabled: true, tool_allowlist: ['get_file'] } }, undefined, 'owner');
    const run = runGrant();
    expect((await rpc(run, 'resources/list')).body).toMatchObject({ result: { resources: [] } });
    for (const [m, params] of [
      ['resources/read', { uri: 'issue://shop/7' }],
      ['prompts/get', { name: 'triage' }],
    ] as const) {
      expect((await rpc(run, m, params)).body).toMatchObject({ error: { code: -32602 } });
    }
    expect(seen.map((s) => s.body.method)).toEqual(['resources/list']);
    expect(audit()).toEqual([
      ['mcp:resources/read', 'refused'],
      ['mcp:prompts/get', 'refused'],
    ]);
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

  describe('after a master restart (VM-2324): the session goes on, its client does not list the tools again', () => {
    const restart = (answer: typeof fetch = fakeFetch) => {
      seen = [];
      proxy = new IntegrationMcpProxy({ integrations: service, ops, repos: mdb.repos, fetch: answer });
    };
    const methods = () => seen.map((s) => s.body.method);

    it('a read-only tool stays usable; the list is asked for once, with the session of the caller', async () => {
      const run = runGrant();
      await rpc(run, 'tools/list');
      restart();
      expect(JSON.stringify((await rpc(run, 'tools/call', { name: 'search_issues' })).body)).toContain(
        'called search_issues',
      );
      expect(seen[0]!.headers['mcp-session-id']).toBe('sess-1');
      // A write tool stays refused, without asking again.
      expect((await rpc(run, 'tools/call', { name: 'delete_repo' })).body).toMatchObject({ error: { code: -32602 } });
      expect(methods()).toEqual(['tools/list', 'tools/call']);
      expect(audit()).toEqual([
        ['mcp:search_issues', 'ok'],
        ['mcp:delete_repo', 'refused'],
      ]);
    });

    it('a write tool called first is refused; a tool outside the allowlist does not ask the server', async () => {
      const run = runGrant();
      restart();
      expect((await rpc(run, 'tools/call', { name: 'create_issue' })).body).toMatchObject({ error: { code: -32602 } });
      expect(methods()).toEqual(['tools/list']);
      service.patch('hub', { mcp: { enabled: true, tool_allowlist: ['get_file'] } }, undefined, 'owner');
      restart();
      expect((await rpc(run, 'tools/call', { name: 'search_issues' })).body).toMatchObject({ error: { code: -32602 } });
      expect(methods()).toEqual([]);
    });

    it('reads every page of the list, also when a client has listed only the first one', async () => {
      const pages = ((_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { id: number; method: string; params?: { cursor?: string } };
        seen.push({ headers: {}, body });
        const result =
          body.method !== 'tools/list'
            ? { content: [] }
            : body.params?.cursor === 'p2'
              ? { tools: [TOOLS[1]] }
              : { tools: [TOOLS[0]], nextCursor: 'p2' };
        return Promise.resolve(Response.json({ jsonrpc: '2.0', id: body.id, result }));
      }) as typeof fetch;
      restart(pages);
      await rpc(runGrant(), 'tools/list');
      expect((await rpc(runGrant(), 'tools/call', { name: 'get_file' })).body).toMatchObject({ result: {} });
      expect(methods()).toEqual(['tools/list', 'tools/list', 'tools/list', 'tools/call']);
    });

    it('a server that does not list its tools is an error of the server, not a missing tool; the next call asks again', async () => {
      const run = runGrant();
      restart(((_url: string, init?: RequestInit) => {
        const { id } = JSON.parse(String(init?.body)) as { id: number };
        return Promise.resolve(Response.json({ jsonrpc: '2.0', id, error: { code: -32000, message: 'starting' } }));
      }) as typeof fetch);
      await expect(rpc(run, 'tools/call', { name: 'search_issues' })).rejects.toMatchObject({ statusCode: 502 });
      expect(audit()).toEqual([['mcp:search_issues', '502 unavailable']]);
      restart();
      expect((await rpc(run, 'tools/call', { name: 'search_issues' })).body).toMatchObject({ result: {} });
    });

    it('another server behind the integration starts from nothing', async () => {
      const run = runGrant();
      await rpc(run, 'tools/list');
      service.patch(
        'hub',
        { mcp: { enabled: true, server: { transport: 'http', url: 'https://mcp2.hub.example.com/mcp' } } },
        undefined,
        'owner',
      );
      seen = [];
      await rpc(run, 'tools/call', { name: 'search_issues' });
      expect(methods()).toEqual(['tools/list', 'tools/call']);
    });

    it('counts against the rate limit once', async () => {
      rate = 1;
      const run = runGrant();
      restart();
      expect((await rpc(run, 'tools/call', { name: 'search_issues' })).body).toMatchObject({ result: {} });
      await expect(rpc(run, 'tools/call', { name: 'search_issues' })).rejects.toMatchObject({ statusCode: 429 });
    });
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

  describe('stdio server in a node sidecar (VM-1058)', () => {
    type Sent = { nodeId: string; spec: NodeMcpSidecarSpec; message: Record<string, unknown> };
    let sent: Sent[];
    let stopped: [string, string][];
    let nodes: { id: string; name: string; secure: boolean }[];
    let failWith: Error | null;

    beforeEach(() => {
      sent = [];
      stopped = [];
      failWith = null;
      nodes = [
        { id: 'N2', name: 'beta', secure: true },
        { id: 'N1', name: 'alpha', secure: true },
      ];
      proxy.attachSidecars({
        nodes: () => [...nodes].sort((a, b) => a.name.localeCompare(b.name)),
        send: (nodeId, spec, message) => {
          sent.push({ nodeId, spec, message });
          if (failWith) return Promise.reject(failWith);
          if (message.id === undefined) return Promise.resolve(null);
          const result =
            message.method === 'tools/list'
              ? { tools: TOOLS }
              : { content: [{ type: 'text', text: `called (echo ${TOKEN})` }] };
          return Promise.resolve({ jsonrpc: '2.0', id: message.id, result });
        },
        stop: (nodeId, key) => {
          stopped.push([nodeId, key]);
          return Promise.resolve(true);
        },
      });
      service.patch(
        'hub',
        {
          mcp: {
            enabled: true,
            server: { transport: 'stdio', command: 'npx', args: ['-y', 'hub-mcp'], env: { HUB_REGION: 'eu' } },
          },
        },
        undefined,
        'owner',
      );
    });

    it('stores the defaults and refuses a secret in the plain env', () => {
      expect(service.rowOf('hub').mcp.server).toEqual({
        transport: 'stdio',
        command: 'npx',
        args: ['-y', 'hub-mcp'],
        env: { HUB_REGION: 'eu' },
        credential_env: 'MCP_TOKEN',
        memory_mb: 256,
        node: null,
      });
      expect(() =>
        service.patch(
          'hub',
          { mcp: { enabled: true, server: { transport: 'stdio', command: 'x', env: { API_TOKEN: 'abcdefgh12345' } } } },
          undefined,
          'owner',
        ),
      ).toThrow(/looks like a secret/);
      expect(proxy.entries(projectId, 'dev')[0]).toMatchObject({ name: 'integration-hub', transport: 'http' });
    });

    it('forwards over the node channel with the credential only in the secret env; filters, audits and scrubs', async () => {
      const run = runGrant();
      const init = await rpc(run, 'initialize', { protocolVersion: '2025-06-18' });
      expect(init.status).toBe(200);
      expect((await rpc(run, 'notifications/initialized', undefined, null)).status).toBe(202);
      expect(toolNames(await rpc(run, 'tools/list'))).toEqual(['search_issues', 'get_file']);
      const ok = await rpc(run, 'tools/call', { name: 'get_file' });
      expect(JSON.stringify(ok.body)).not.toContain(TOKEN);
      const refused = await rpc(run, 'tools/call', { name: 'delete_repo' });
      expect(refused.body).toMatchObject({ error: { code: -32602 } });
      expect(seen).toEqual([]); // nothing went to the http fetch
      expect(sent.map((s) => [s.nodeId, s.message.method])).toEqual([
        ['N1', 'initialize'],
        ['N1', 'notifications/initialized'],
        ['N1', 'tools/list'],
        ['N1', 'tools/call'],
      ]);
      const spec = sent[0]!.spec;
      expect(spec).toMatchObject({
        key: service.rowOf('hub').id,
        command: 'npx',
        args: ['-y', 'hub-mcp'],
        env: { HUB_REGION: 'eu' },
        secret_env: { MCP_TOKEN: TOKEN },
        memory_mb: 256,
      });
      expect(JSON.stringify(spec.env)).not.toContain(TOKEN);
      expect(audit()).toEqual([
        ['mcp:get_file', 'ok'],
        ['mcp:delete_repo', 'refused'],
      ]);
    });

    it('keeps the node while it stays connected; honours the toggle node; needs a secure channel', async () => {
      const run = runGrant();
      await rpc(run, 'tools/list');
      nodes.push({ id: 'N0', name: 'aaa', secure: true });
      await rpc(run, 'tools/list');
      expect(sent.map((s) => s.nodeId)).toEqual(['N1', 'N1']);
      nodes = nodes.filter((n) => n.id !== 'N1');
      await rpc(run, 'tools/list');
      expect(sent.at(-1)!.nodeId).toBe('N0');

      service.patch(
        'hub',
        { mcp: { enabled: true, server: { transport: 'stdio', command: 'npx', node: 'beta' } } },
        undefined,
        'owner',
      );
      await rpc(run, 'tools/list');
      expect(sent.at(-1)!.nodeId).toBe('N2');
      nodes = nodes.map((n) => ({ ...n, secure: false }));
      await expect(rpc(run, 'tools/list')).rejects.toMatchObject({ statusCode: 409, details: { reason: 'insecure' } });
      nodes = [];
      await expect(rpc(run, 'tools/list')).rejects.toMatchObject({
        statusCode: 409,
        details: { reason: 'node_unavailable' },
      });
    });

    it('reports a node failure scrubbed and audits it', async () => {
      const run = runGrant();
      await rpc(run, 'tools/list');
      failWith = new Error(`the MCP server of hub exited (1): bad token ${TOKEN}`);
      const err = await rpc(run, 'tools/call', { name: 'get_file' }).catch((e: Error) => e);
      expect(err).toMatchObject({ statusCode: 502 });
      expect(String((err as Error).message)).not.toContain(TOKEN);
      expect(audit().at(-1)).toEqual(['mcp:get_file', '502 unavailable']);
    });

    it('stops the sidecar when the toggle goes off or back to http', async () => {
      await rpc(runGrant(), 'tools/list');
      await proxy.syncSidecars();
      expect(stopped).toEqual([]);
      service.patch(
        'hub',
        { mcp: { enabled: true, server: { transport: 'http', url: 'https://mcp.hub.example.com/mcp' } } },
        undefined,
        'owner',
      );
      await proxy.syncSidecars();
      expect(stopped).toEqual([['N1', service.rowOf('hub').id]]);
    });
  });
});
