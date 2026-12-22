/**
 * VM-2222: "MCP for agents" proxy: which tools are read-only is known only from the tools/list answers this master
 * process has forwarded (`IntegrationMcpProxy.readOnly`, in memory). After a master restart a session that is still
 * running (its client listed the tools once, at its start) gets every tool call refused as "not available".
 * Expected: SPEC §17.44.6 the proxy filters "tools by the allowlist and the run's permissions"; runs survive a master
 * restart (SPEC §4), so a read-only tool the session was given stays usable.
 */
import { ExtensionRegistry } from '../../../../packages/shared/src/index.js';
import { FakeIntegrationAdapter } from '../../../../packages/shared/src/testing/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { PermissionService } from '../../../../packages/master/src/auth/permissions.js';
import type { Grant } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { IntegrationMcpProxy } from '../../../../packages/master/src/integrations/mcp-proxy.js';
import { IntegrationOpsService } from '../../../../packages/master/src/integrations/ops.js';
import { IntegrationService } from '../../../../packages/master/src/integrations/service.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { InlineSecrets, SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
let projectId: string;

/** The remote MCP server: one read-only tool, one that writes. */
const upstream = ((_url: string, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body)) as { id: number; method: string; params?: { name?: string } };
  const result =
    body.method === 'tools/list'
      ? { tools: [{ name: 'search_issues', annotations: { readOnlyHint: true } }, { name: 'delete_repo' }] }
      : { content: [{ type: 'text', text: `called ${body.params?.name}` }] };
  return Promise.resolve(Response.json({ jsonrpc: '2.0', id: body.id, result }));
}) as typeof fetch;

/** What a master process builds at its start, over the same database. */
function bootMaster(): { service: IntegrationService; proxy: IntegrationMcpProxy } {
  const events = new EventBus({ repos: db.repos, transaction: db.transaction });
  const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 5), redactor: new Redactor() });
  const service = new IntegrationService({
    repos: db.repos,
    registry: new ExtensionRegistry().register('adapter', new FakeIntegrationAdapter('fakehub', ['git', 'mcp'])),
    vault,
    inline: new InlineSecrets(vault, events),
    events,
  });
  const ops = new IntegrationOpsService({
    integrations: service,
    repos: db.repos,
    permissions: new PermissionService(db.repos),
    events,
    ratePerMinute: () => 60,
  });
  return { service, proxy: new IntegrationMcpProxy({ integrations: service, ops, repos: db.repos, fetch: upstream }) };
}

beforeEach(() => {
  db = memoryDb();
  projectId = db.repos.projects.create({ slug: 'shop', name: 'Shop' }).id;
});
afterEach(() => db.close());

/** The integration with its MCP server, one running dev run, and that run's JSON-RPC calls through a proxy. */
function setup(service: IntegrationService) {
  service.create(
    {
      name: 'hub',
      provider: 'fakehub',
      url: 'https://hub.example.com',
      auth: { method: 'token', secret: { value: 'fake-mcp-credential-value-1234' } }, // secret-scan: allow (fake)
      allowed_projects: [projectId],
      mcp: { enabled: true, server: { transport: 'http', url: 'https://mcp.hub.example.com/mcp' }, modes: ['dev'] },
    },
    'owner',
  );
  const run = () => {
    const { id } = db.repos.runs.create({
      project_id: projectId,
      mode: 'dev',
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);
    const grant: Grant = { kind: 'run', run: id, project: projectId };
    const rpc = async (proxy: IntegrationMcpProxy, method: string, params: object = {}) =>
      JSON.stringify(
        (await proxy.handle('hub', { jsonrpc: '2.0', id: 1, method, params }, { grant }, `run:${id}`, {})).body,
      );
    return {
      list: (proxy: IntegrationMcpProxy) => rpc(proxy, 'tools/list'),
      call: (proxy: IntegrationMcpProxy) => rpc(proxy, 'tools/call', { name: 'search_issues', arguments: {} }),
    };
  };
  return run;
}

it('a running session keeps its read-only MCP tools across a master restart', async () => {
  const before = bootMaster();
  const session = setup(before.service)();
  // The session starts: its client lists the tools once, then calls them.
  await session.list(before.proxy);
  expect(await session.call(before.proxy)).toContain('called search_issues');

  // The master restarts (an update); the run and its session go on.
  const after = bootMaster();
  expect(await session.call(after.proxy)).toContain('called search_issues');
});

it('control: once any session has listed the tools again, the running one may use them again', async () => {
  const before = bootMaster();
  const run = setup(before.service);
  const session = run();
  await session.list(before.proxy);

  const after = bootMaster();
  await run().list(after.proxy); // another run starts
  expect(await session.call(after.proxy)).toContain('called search_issues');
});
