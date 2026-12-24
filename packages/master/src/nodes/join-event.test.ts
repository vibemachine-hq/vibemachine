// The join event names the token it used up (VM-2569): the Add node dialog tells a used token from a revoked one by it.
import { PROTOCOL_VERSION } from '@vibem/shared';
import { expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TokenService } from '../auth/tokens.js';
import { EventBus } from '../events/index.js';
import { NodeService } from './service.js';

it('a created join token is audited with its actor, never its secret; without an actor it is not (VM-2913)', () => {
  const db = memoryDb();
  const svc = new NodeService({
    db,
    tokens: new TokenService({ repos: db.repos, now: db.clock! }),
    events: new EventBus({ repos: db.repos }),
    now: db.clock!,
  });
  try {
    const { token, secret } = svc.createJoinToken({ name: 'nuc' }, 'owner');
    svc.createJoinToken({ name: 'local node' });
    const events = db.repos.events.list({ type: 'token.created' });
    expect(events).toEqual([
      expect.objectContaining({ actor: 'owner', data: { id: token.id, name: 'nuc', scope: 'join' } }),
    ]);
    expect(JSON.stringify(events)).not.toContain(secret);
  } finally {
    svc.stop();
    db.close();
  }
});

it('a join publishes node.status with the id of its join token, never its secret', () => {
  const db = memoryDb();
  const svc = new NodeService({
    db,
    tokens: new TokenService({ repos: db.repos, now: db.clock! }),
    events: new EventBus({ repos: db.repos }),
    now: db.clock!,
  });
  try {
    const { token, secret } = svc.createJoinToken({ name: 'nuc' });
    const hello = { proto: PROTOCOL_VERSION, vibem_version: '0.5.0', arch: 'x64' };
    const { node } = svc.join({ token: secret, name: 'nuc', hello } as never);
    const events = db.repos.events.list({ type: 'node.status' });
    expect(events.map((e) => e.data)).toEqual([expect.objectContaining({ node_id: node.id, join_token_id: token.id })]);
    expect(JSON.stringify(events)).not.toContain(secret);
  } finally {
    svc.stop();
    db.close();
  }
});
