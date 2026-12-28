/**
 * Task 454: a project purge that cannot reach a node (offline, older protocol, failed) is kept as a pending purge and
 * `project.purge` is sent again when the node next says hello; a deleted node drops its entries.
 */
import { PROTOCOL_VERSION } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TokenService } from '../auth/tokens.js';
import { EventBus } from '../events/index.js';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { NodeService, type NodeSocket } from './service.js';

class FakeSocket implements NodeSocket {
  sent: Record<string, unknown>[] = [];
  closed = false;
  private msg: ((d: unknown) => void)[] = [];
  private closeL: (() => void)[] = [];
  /** How the fake node answers `project.purge`. */
  answer: (m: Record<string, unknown>) => Record<string, unknown> | null = (m) => ({
    type: 'command.result',
    request_id: m.request_id,
    ok: true,
    result: { containers: 1, images: 0, volumes: 2, dirs: ['workspaces/shop'], errors: [] },
  });
  send(data: string): void {
    const m = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(m);
    if (m.type === 'project.purge') {
      const reply = this.answer(m);
      if (reply) queueMicrotask(() => this.emit(reply));
    }
  }
  close(): void {
    this.closed = true;
    for (const l of this.closeL) l();
  }
  on(event: 'message' | 'close', listener: (d: unknown) => void): unknown {
    if (event === 'message') this.msg.push(listener);
    else this.closeL.push(listener as () => void);
    return this;
  }
  emit(m: object): void {
    for (const l of this.msg) l(JSON.stringify(m));
  }
  hello(proto = PROTOCOL_VERSION): void {
    this.emit({ type: 'hello', proto, vibem_version: '0.4.0', arch: 'arm64' });
  }
  purges(): Record<string, unknown>[] {
    return this.sent.filter((m) => m.type === 'project.purge');
  }
}

const P1 = { id: '01KAAAAAAAAAAAAAAAAAAAAAA1', slug: 'shop' };
const P2 = { id: '01KAAAAAAAAAAAAAAAAAAAAAA2', slug: 'blog' };
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

let mdb: MasterDatabase;
let svc: NodeService;

beforeEach(() => {
  mdb = memoryDb();
  svc = new NodeService({
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    events: new EventBus({ repos: mdb.repos }),
    helloTimeoutMs: 60_000,
  });
});
afterEach(() => {
  svc.stop();
  mdb.close();
});

describe('pending node purges (task 454)', () => {
  it('an offline node gets the purge on its next hello; the entry goes once it succeeded', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const lines = await svc.purgeProject(P1);
    expect(lines).toEqual(['node pi: offline — purged when it reconnects']);
    expect(mdb.repos.nodePurges.list(node.id)).toMatchObject([{ project_id: P1.id, slug: 'shop', attempts: 0 }]);

    const sock = new FakeSocket();
    svc.attach(node.id, sock);
    sock.hello();
    await flush();
    expect(sock.purges()).toMatchObject([{ project_id: P1.id, slug: 'shop' }]);
    expect(mdb.repos.nodePurges.list()).toEqual([]);
    const ev = mdb.repos.events.list({ types: ['node.project_purged'] });
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ node_id: node.id });
    expect(ev[0]!.summary).toContain('purged project shop');
  });

  it('a connected node is purged at once and leaves nothing pending', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const sock = new FakeSocket();
    svc.attach(node.id, sock);
    sock.hello();
    await flush();
    const lines = await svc.purgeProject(P1);
    expect(lines[0]).toContain('node pi: removed 1 containers, 0 images, 2 volumes, workspaces/shop');
    expect(mdb.repos.nodePurges.list()).toEqual([]);
  });

  it('what the node kept on purpose is named and leaves nothing pending (VM-3089)', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const sock = new FakeSocket();
    sock.answer = (m) => ({
      type: 'command.result',
      request_id: m.request_id,
      ok: true,
      result: { containers: 0, images: 0, volumes: 0, dirs: [], kept: ['container mine'], errors: [] },
    });
    svc.attach(node.id, sock);
    sock.hello();
    await flush();
    const lines = await svc.purgeProject(P1);
    expect(lines[0]).toMatch(/; kept: container mine$/);
    expect(mdb.repos.nodePurges.list()).toEqual([]);
  });

  it('a failed purge stays pending (attempts, error) and is retried on the next hello', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const sock = new FakeSocket();
    sock.answer = (m) => ({
      type: 'command.result',
      request_id: m.request_id,
      ok: false,
      error: { code: 'failed', message: 'docker down' },
    });
    svc.attach(node.id, sock);
    sock.hello();
    await flush();
    const lines = await svc.purgeProject(P1);
    expect(lines[0]).toBe('node pi: purge failed (retried when it reconnects): docker down');
    expect(mdb.repos.nodePurges.list(node.id)).toMatchObject([{ attempts: 1, last_error: 'docker down' }]);

    // Reconnect: still failing → attempts grow; then it works.
    const again = new FakeSocket();
    again.answer = sock.answer;
    svc.attach(node.id, again);
    again.hello();
    await flush();
    expect(mdb.repos.nodePurges.list(node.id)).toMatchObject([{ attempts: 2 }]);
    const ok = new FakeSocket();
    svc.attach(node.id, ok);
    ok.hello();
    await flush();
    expect(ok.purges()).toHaveLength(1);
    expect(mdb.repos.nodePurges.list()).toEqual([]);
  });

  it('a purge that left something behind stays pending like a failed one (VM-2456)', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const sock = new FakeSocket();
    const result = { containers: 1, images: 0, volumes: 0, dirs: [], errors: ['cache/x: EACCES'] };
    sock.answer = (m) => ({ type: 'command.result', request_id: m.request_id, ok: true, result });
    svc.attach(node.id, sock);
    sock.hello();
    await flush();
    expect((await svc.purgeProject(P1))[0]).toContain('retried when it reconnects): removed 1 containers');
    expect(mdb.repos.nodePurges.list(node.id)[0]?.last_error).toContain('errors: cache/x: EACCES');
  });

  it('a purge sent later leaves the workspaces of a new project with the old slug alone (VM-2456)', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    await svc.purgeProject(P1);
    mdb.repos.projects.create({ slug: 'shop', name: 'New shop' });
    const sock = new FakeSocket();
    svc.attach(node.id, sock);
    sock.hello();
    await flush();
    expect(sock.purges()).toMatchObject([{ project_id: P1.id, slug: P1.id.toLowerCase() }]);
    expect(mdb.repos.nodePurges.list()).toEqual([]);
  });

  it('an older node keeps the purge until it reconnects updated (≥ 20); several purges go in order', async () => {
    const node = mdb.repos.nodes.create({ name: 'old', arch: 'arm64' });
    const sock = new FakeSocket();
    svc.attach(node.id, sock);
    sock.hello(19);
    await flush();
    // Since protocol 21 (task 480) a protocol-19 node is outside the N-1 window and counts as offline; either way
    // the purge waits for the node.
    expect((await svc.purgeProject(P1))[0]).toMatch(/protocol 19 < 20|offline — purged when it reconnects/);
    await svc.purgeProject(P2);
    expect(sock.purges()).toEqual([]);
    expect(mdb.repos.nodePurges.list(node.id).map((p) => p.slug)).toEqual(['shop', 'blog']);

    const updated = new FakeSocket();
    svc.attach(node.id, updated);
    // The oldest protocol still inside the N-1 window (≥ 20 since task 541's protocol 22).
    updated.hello(PROTOCOL_VERSION - 1);
    await flush();
    expect(updated.purges().map((m) => m.slug)).toEqual(['shop', 'blog']);
    expect(mdb.repos.nodePurges.list()).toEqual([]);
  });

  it('deleting the node drops its pending purges', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    await svc.purgeProject(P1);
    expect(mdb.repos.nodePurges.list()).toHaveLength(1);
    mdb.repos.nodes.delete(node.id);
    expect(mdb.repos.nodePurges.list()).toEqual([]);
  });
});

describe('deploy targets from the hello (task VM-231)', () => {
  it('a node lists its deploy targets in the hello; an older protocol or an offline node has none', async () => {
    const node = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' });
    const sock = new FakeSocket();
    svc.attach(node.id, sock);
    expect(svc.deployTargetsOf(node.id)).toEqual([]);
    sock.emit({
      type: 'hello',
      proto: PROTOCOL_VERSION,
      vibem_version: '0.4.0',
      arch: 'arm64',
      capabilities: {
        providers: ['claude'],
        deploy_targets: ['dev', 'staging'],
        deploy_targets_refused: [{ name: 'prod', reason: 'an instance never deploys itself' }],
      },
    });
    await flush();
    expect(svc.deployTargetsOf(node.id)).toEqual(['dev', 'staging']);
    // With the refused entries for the node page and placement errors (VM-257).
    expect(svc.deployTargetsInfo(node.id)).toEqual({
      names: ['dev', 'staging'],
      refused: [{ name: 'prod', reason: 'an instance never deploys itself' }],
    });
    sock.close();
    expect(svc.deployTargetsOf(node.id)).toEqual([]);
    expect(svc.deployTargetsInfo(node.id)).toBeNull();
    const old = new FakeSocket();
    svc.attach(node.id, old);
    old.emit({
      type: 'hello',
      proto: 30,
      vibem_version: '0.3.0',
      arch: 'arm64',
      capabilities: { deploy_targets: ['dev'] },
    });
    await flush();
    // Protocol 30 predates deploy targets; since 32 (VM-255) the master no longer even accepts it (N-1 only).
    expect(svc.protocolOf(node.id)).toBeNull();
    expect(svc.deployTargetsOf(node.id)).toEqual([]);
  });
});
