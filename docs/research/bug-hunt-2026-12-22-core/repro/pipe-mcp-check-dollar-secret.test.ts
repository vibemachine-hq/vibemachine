/**
 * VM-2222: the MCP check puts a secret into an env or header value with `value.replace('{{secret:X}}', secret)`: `$$`,
 * `$&`, `` $` `` and `$'` in the secret are replacement patterns, so the node checks the server with another credential.
 * The check fails, and runs on that node do not get the server (task 137), though a run would start it with the
 * right value.
 * Expected: SPEC §13: the check starts the server with its configured env; the secret arrives as it is stored.
 */
import type { NodeMcpCheckMessage, Node } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/index.js';
import { McpService } from '../../../../packages/master/src/mcp/index.js';
import { Redactor } from '../../../../packages/master/src/redact.js';
import { InlineSecrets, SecretVault } from '../../../../packages/master/src/secrets/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let db: MasterDatabase;
beforeEach(() => (db = memoryDb()));
afterEach(() => db.close());

it.each([
  ['control: no pattern', 'pa-ss-w0rd-fake'],
  ['$$', 'pa$$w0rd-fake'],
  ['$&', 'pa$&w0rd-fake'],
])('the node checks the server with the stored secret (%s)', async (_name, secret) => {
  const events = new EventBus({ repos: db.repos, transaction: db.transaction });
  const vault = new SecretVault({ repos: db.repos, key: Buffer.alloc(32, 5), redactor: new Redactor() });
  vault.put({ name: 'TRACKER_PASSWORD', value: secret }); // secret-scan: allow (fake)
  const mcp = new McpService({ repos: db.repos, vault, inline: new InlineSecrets(vault, events), events });
  const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never) as Node;
  const sent: NodeMcpCheckMessage['server'][] = [];
  mcp.nodes = {
    connectedNodes: () => [node],
    channelSecure: () => true,
    mcpCheck: (_id, server) => {
      sent.push(server);
      const ok = server.env?.TRACKER_PASSWORD === secret;
      return Promise.resolve({ ok, tools: [], schema_tokens: 0, ms: 1, error: ok ? null : '401 Unauthorized' });
    },
  } as NonNullable<McpService['nodes']>;
  mcp.create({
    name: 'tracker',
    transport: 'stdio',
    command: 'tracker-mcp',
    env: { TRACKER_PASSWORD: '{{secret:TRACKER_PASSWORD}}' },
  } as never);
  const res = await mcp.check('tracker');
  expect(sent[0]!.env).toEqual({ TRACKER_PASSWORD: secret });
  expect(res.checks[0]!.ok).toBe(true);
});
