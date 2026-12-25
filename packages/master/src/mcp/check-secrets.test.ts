// The MCP check starts the server with its secrets as they are stored: `$$`, `$&` or a `{{secret:…}}` inside one is text (VM-2325).
import type { Node, NodeMcpCheckMessage } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/index.js';
import { Redactor } from '../redact.js';
import { InlineSecrets, SecretVault } from '../secrets/index.js';
import { McpService } from './index.js';

let db: MasterDatabase;
beforeEach(() => (db = memoryDb()));
afterEach(() => db.close());

it.each([
  ['control: no pattern', 'pa-ss-w0rd-fake'],
  ['$$', 'pa$$w0rd-fake'],
  ['$&', 'pa$&w0rd-fake'],
  ['a secret reference', 'pa{{secret:OTHER}}w0rd-fake'],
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
