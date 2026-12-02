// Removing a node with a wipe (task VM-275): what the master does with each kind of answer — protocol, plan, silence.
// Also the hello's build commit kept per connection (task VM-438) and the self-update answers (task VM-439).
import { PROTOCOL_VERSION } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenService } from '../auth/tokens.js';
import { EventBus } from '../events/index.js';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { NODE_REMOVE_PROTOCOL, NodeService, type NodeSocket } from './service.js';

class FakeSocket implements NodeSocket {
  sent: Record<string, unknown>[] = [];
  closed: string[] = [];
  private msg: ((d: unknown) => void)[] = [];
  /** The answer to `node.remove`; null = silence. */
  answer: object | null = { ok: true, result: { container: 'vibem-node', volumes: [], data_dir: '/d', notes: [] } };
  /** The answer to `node.self_update` (task VM-439). */
  update: object | null = null;
  /** The answer to `node.smoke_run` (task VM-468). */
  smoke: object | null = null;
  send(data: string): void {
    const m = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(m);
    if (m.type === 'node.self_update' && this.update) {
      const reply = { type: 'command.result', request_id: m.request_id, ...this.update };
      queueMicrotask(() => this.emit(reply));
    }
    if (m.type === 'node.smoke_run' && this.smoke) {
      const reply = { type: 'command.result', request_id: m.request_id, ...this.smoke };
      queueMicrotask(() => this.emit(reply));
    }
    if (m.type === 'node.remove' && this.answer) {
      const reply = { type: 'command.result', request_id: m.request_id, ...this.answer };
      queueMicrotask(() => this.emit(reply));
    }
  }
  close(_code?: number, reason?: string): void {
    this.closed.push(reason ?? '');
  }
  on(event: 'message' | 'close', listener: (d: unknown) => void): unknown {
    if (event === 'message') this.msg.push(listener);
    return this;
  }
  emit(m: object): void {
    for (const l of this.msg) l(JSON.stringify(m));
  }
}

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
  vi.useRealTimers();
  svc.stop();
  mdb.close();
});

async function connect(proto: number, name = 'pi') {
  const node = mdb.repos.nodes.create({ name, arch: 'arm64' });
  const sock = new FakeSocket();
  svc.attach(node.id, sock);
  sock.emit({ type: 'hello', proto, vibem_version: '0.4.0', arch: 'arm64' });
  await flush();
  return { node, sock };
}

describe('NodeService.remove with a wipe (task VM-275)', () => {
  it('asks the node first, then removes it; without a wipe the node is not asked', async () => {
    expect(NODE_REMOVE_PROTOCOL).toBe(33);
    const { node, sock } = await connect(PROTOCOL_VERSION);
    const res = await svc.remove(node.id, 'owner', { wipe: true });
    expect(res).toMatchObject({ removed: true, wiped: true, wipe: { container: 'vibem-node', data_dir: '/d' } });
    expect(sock.sent.filter((m) => m.type === 'node.remove')).toEqual([
      { type: 'node.remove', request_id: expect.any(String), wipe: true },
    ]);
    expect(sock.closed).toEqual(['node removed']);
    expect(mdb.repos.nodes.get(node.id)).toBeUndefined();

    const plain = await connect(PROTOCOL_VERSION, 'keep');
    expect(await svc.remove(plain.node.id)).toMatchObject({ wiped: false, notes: [] });
    expect(plain.sock.sent.some((m) => m.type === 'node.remove')).toBe(false);
  });

  it('an older node or a node without a plan keeps its data, with a note; a refusal says why', async () => {
    // A node older than node.remove exists only while the master still accepts its protocol (N-1).
    if ((NODE_REMOVE_PROTOCOL as number) === PROTOCOL_VERSION) {
      const old = await connect(PROTOCOL_VERSION - 1, 'old');
      expect(await svc.remove(old.node.id, 'owner', { wipe: true })).toMatchObject({
        wiped: false,
        notes: [`old speaks protocol ${PROTOCOL_VERSION - 1} and cannot wipe itself: its data stays on the machine`],
      });
      expect(old.sock.sent.some((m) => m.type === 'node.remove')).toBe(false);
    }
    const odd = await connect(PROTOCOL_VERSION, 'odd');
    odd.sock.answer = { ok: true, result: { nope: 1 } };
    expect((await svc.remove(odd.node.id, 'owner', { wipe: true })).notes).toEqual([
      'odd cannot wipe itself (it gave no plan): its data stays on the machine',
    ]);
    const busy = await connect(PROTOCOL_VERSION, 'busy');
    busy.sock.answer = { ok: false, error: { code: 'failed', message: 'disk on fire' } };
    expect((await svc.remove(busy.node.id, 'owner', { wipe: true })).notes).toEqual([
      'busy cannot wipe itself (disk on fire): its data stays on the machine',
    ]);
  });

  it('a node that does not answer keeps its record (504), so the owner can try again', async () => {
    const { node, sock } = await connect(PROTOCOL_VERSION);
    sock.answer = null;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = svc.remove(node.id, 'owner', { wipe: true });
    const check = expect(pending).rejects.toMatchObject({ statusCode: 504 });
    await vi.advanceTimersByTimeAsync(30_000);
    await check;
    expect(mdb.repos.nodes.get(node.id)).toBeDefined();
    expect(sock.closed).toEqual([]);
  });
});

describe('the build a node runs (task VM-438)', () => {
  it('comes from its hello; unknown for an older node; null while it is not connected', async () => {
    const node = mdb.repos.nodes.create({ name: 'b', arch: 'arm64' });
    expect(svc.liveBuild(node.id)).toBeNull();
    const sock = new FakeSocket();
    svc.attach(node.id, sock);
    sock.emit({
      type: 'hello',
      proto: PROTOCOL_VERSION,
      vibem_version: '0.4.0',
      arch: 'arm64',
      build_commit: 'abc1234',
    });
    await flush();
    expect(svc.liveBuild(node.id)).toEqual({ commit: 'abc1234' });
    const old = await connect(PROTOCOL_VERSION - 1, 'old');
    expect(svc.liveBuild(old.node.id)).toEqual({ commit: null });
  });
});

describe('NodeService.selfUpdate (task VM-439)', () => {
  const input = { image: 'reg/vibemachine:0.4.1-arm64', registry: 'reg', username: 'pull', password: 'pw' };
  it('sends node.self_update and returns the plan; maps the node codes; older nodes are outdated', async () => {
    const { node, sock } = await connect(PROTOCOL_VERSION);
    const plan = { container: 'vibem-node', from_image: 'vibemachine:dev', to_image: input.image, helper: 'h' };
    sock.update = { ok: true, result: plan };
    expect(await svc.selfUpdate(node.id, input)).toEqual(plan);
    expect(sock.sent.find((m) => m.type === 'node.self_update')).toMatchObject({
      ...input,
      request_id: expect.any(String),
    });
    sock.update = { ok: false, error: { code: 'unsupported', message: 'not in a container' } };
    await expect(svc.selfUpdate(node.id, input)).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'node_unsupported' },
    });
    sock.update = { ok: false, error: { code: 'up_to_date', message: 'same image' } };
    await expect(svc.selfUpdate(node.id, input)).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'up_to_date' },
    });
    sock.update = { ok: false, error: { code: 'pull_failed', message: 'unauthorized' } };
    await expect(svc.selfUpdate(node.id, input)).rejects.toMatchObject({
      statusCode: 502,
      details: { reason: 'pull_failed' },
    });
    sock.update = { ok: true, result: { odd: 1 } };
    await expect(svc.selfUpdate(node.id, input)).rejects.toThrow(/invalid self-update result/);
    // Older nodes (protocol < 33) exist only while the master still accepts them (N-1).
    if ((NODE_REMOVE_PROTOCOL as number) === PROTOCOL_VERSION) {
      const old = await connect(PROTOCOL_VERSION - 1, 'old');
      await expect(svc.selfUpdate(old.node.id, input)).rejects.toMatchObject({ details: { reason: 'node_outdated' } });
    }
  });
});

describe('NodeService.smokeRun (task VM-468)', () => {
  it('sends node.smoke_run to a node with the capability and parses its result; refuses one without it', async () => {
    const plain = await connect(PROTOCOL_VERSION, 'plain');
    expect(svc.canSmokeRun(plain.node.id)).toBe(false);
    await expect(svc.smokeRun(plain.node.id, null)).rejects.toMatchObject({ details: { reason: 'node_unsupported' } });

    const node = mdb.repos.nodes.create({ name: 'deck', arch: 'arm64' });
    const sock = new FakeSocket();
    svc.attach(node.id, sock);
    sock.emit({
      type: 'hello',
      proto: PROTOCOL_VERSION,
      vibem_version: '0.4.0',
      arch: 'arm64',
      capabilities: { smoke_run: true },
    });
    await flush();
    expect(svc.canSmokeRun(node.id)).toBe(true);
    const result = {
      ok: true,
      runtime: 'docker',
      image: 'run:1',
      exit_code: 0,
      output: ['hello'],
      duration_ms: 700,
      error: null,
    };
    sock.smoke = { ok: true, result };
    expect(await svc.smokeRun(node.id, 'run:1')).toEqual(result);
    expect(sock.sent.find((m) => m.type === 'node.smoke_run')).toEqual({
      type: 'node.smoke_run',
      request_id: expect.any(String),
      image: 'run:1',
    });
    sock.smoke = { ok: false, error: { code: 'unsupported', message: 'this node cannot start a hello run' } };
    await expect(svc.smokeRun(node.id, null)).rejects.toMatchObject({ details: { reason: 'unsupported' } });
    sock.smoke = { ok: true, result: { ok: 'yes' } };
    await expect(svc.smokeRun(node.id, null)).rejects.toThrow(/invalid hello run result/);
  });
});
