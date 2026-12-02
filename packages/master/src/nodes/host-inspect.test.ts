// Read-only host inspection through the node (task VM-136, protocol 34 `host.inspect`): what the master sends, how it
// reads the answer, what it audits and how older or silent nodes are refused.
import { PROTOCOL_VERSION } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenService } from '../auth/tokens.js';
import { EventBus } from '../events/index.js';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { HOST_INSPECT_PROTOCOL, NodeService, type NodeSocket } from './service.js';

const RESULT = {
  ok: true,
  exit_code: 0,
  signal: null,
  timed_out: false,
  stdout: 'Dec 02 10:00 pi dockerd[812]: API listen on /run/docker.sock\n',
  stderr: '',
  truncated: false,
  error: null,
};

class FakeSocket implements NodeSocket {
  sent: Record<string, unknown>[] = [];
  private msg: ((d: unknown) => void)[] = [];
  /** The answer to `host.inspect`; null = silence. */
  answer: object | null = { ok: true, result: RESULT };
  send(data: string): void {
    const m = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(m);
    if (m.type === 'host.inspect' && this.answer) {
      const reply = { type: 'command.result', request_id: m.request_id, ...this.answer };
      queueMicrotask(() => this.emit(reply));
    }
  }
  close(): void {}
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
const audits = () => mdb.repos.events.list({ types: ['node.inspect'], limit: 10 });
beforeEach(() => {
  mdb = memoryDb();
  const bus = new EventBus({ repos: mdb.repos });
  svc = new NodeService({
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    events: bus,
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

describe('NodeService.inspectHost (task VM-136)', () => {
  it('sends host.inspect with the command and limit, returns the result and audits it', async () => {
    expect(HOST_INSPECT_PROTOCOL).toBe(34);
    const { node, sock } = await connect(PROTOCOL_VERSION);
    const res = await svc.inspectHost(
      'pi',
      { argv: ['journalctl', '-D', '/host/var/log/journal', '-u', 'docker'] },
      45,
      'controller:global',
    );
    expect(res).toEqual({ node_id: node.id, node_name: 'pi', result: RESULT });
    expect(sock.sent.filter((m) => m.type === 'host.inspect')).toEqual([
      {
        type: 'host.inspect',
        request_id: expect.any(String),
        command: { argv: ['journalctl', '-D', '/host/var/log/journal', '-u', 'docker'] },
        timeout_s: 45,
      },
    ]);
    const audit = audits();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor: 'controller:global',
      node_id: node.id,
      summary: 'inspect pi (read-only): journalctl -D /host/var/log/journal -u docker → exit 0',
      data: { command: 'journalctl -D /host/var/log/journal -u docker', exit_code: 0, timed_out: false },
    });
  });

  // Only while the previous protocol is still accepted and lacks host.inspect.
  it.runIf((HOST_INSPECT_PROTOCOL as number) === PROTOCOL_VERSION)(
    'older nodes answer node_outdated, offline nodes node_unavailable, nothing is sent',
    async () => {
      const old = await connect(PROTOCOL_VERSION - 1, 'old');
      await expect(svc.inspectHost('old', { script: 'uptime' }, 10, 'owner')).rejects.toMatchObject({
        statusCode: 409,
        details: { reason: 'node_outdated' },
      });
      expect(old.sock.sent.some((m) => m.type === 'host.inspect')).toBe(false);
      mdb.repos.nodes.create({ name: 'off', arch: 'arm64' });
      await expect(svc.inspectHost('off', { script: 'uptime' }, 10, 'owner')).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(audits()).toEqual([]);
    },
  );

  it('a node without the capability is 409 node_unsupported; a failure or a malformed answer is 502', async () => {
    const { sock } = await connect(PROTOCOL_VERSION);
    sock.answer = { ok: false, error: { code: 'unsupported', message: 'this node cannot inspect its host' } };
    await expect(svc.inspectHost('pi', { script: 'uptime' }, 10, 'owner')).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'node_unsupported' },
    });
    sock.answer = { ok: false, error: { code: 'failed', message: 'docker: no such image' } };
    await expect(svc.inspectHost('pi', { script: 'uptime' }, 10, 'owner')).rejects.toMatchObject({
      statusCode: 502,
      message: 'pi could not inspect its host: docker: no such image',
    });
    sock.answer = { ok: true, result: { stdout: 1 } };
    await expect(svc.inspectHost('pi', { script: 'uptime' }, 10, 'owner')).rejects.toMatchObject({
      statusCode: 502,
      message: 'pi could not inspect its host: malformed result',
    });
  });

  it('a silent node times out after the command limit plus a grace (504)', async () => {
    const { sock } = await connect(PROTOCOL_VERSION);
    sock.answer = null;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = svc.inspectHost('pi', { script: 'sleep 100' }, 20, 'owner');
    const caught = pending.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(20_000 + 44_000);
    let settled = false;
    void caught.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await caught).toMatchObject({ statusCode: 504, details: { reason: 'node_timeout' } });
  });
});
