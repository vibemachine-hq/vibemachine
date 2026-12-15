/**
 * Task VM-2106: large attachments stream from the master to the node (`attachment.fetch` → `attachment.chunk`s,
 * acknowledged, → `attachment.end`, protocol 49) within a window of unacknowledged chunks; a node of protocol 48
 * (still accepted, N-1) gets no large task files and is refused a large message attachment with a clear error.
 */
import {
  ATTACHMENT_CHUNK_BYTES,
  ATTACHMENT_STREAM_PROTOCOL,
  ATTACHMENT_STREAM_WINDOW,
  PROTOCOL_VERSION,
  type NodeRunStartMessage,
} from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { HttpError } from '../errors.js';
import { EventBus } from '../events/index.js';
import { NodeService, type NodeSocket } from './service.js';

class FakeSocket implements NodeSocket {
  sent: Record<string, unknown>[] = [];
  /** Chunks sent and not yet acknowledged, and the most there ever were. */
  unacked: number[] = [];
  maxUnacked = 0;
  autoAck = true;
  private msg: ((d: unknown) => void)[] = [];
  send(data: string): void {
    const m = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(m);
    if (m.type === 'run.start' || m.type === 'run.input') {
      queueMicrotask(() => this.emit({ type: 'command.result', request_id: m.request_id, ok: true, result: {} }));
    }
    if (m.type === 'attachment.chunk') {
      this.unacked.push(m.seq as number);
      this.maxUnacked = Math.max(this.maxUnacked, this.unacked.length);
      if (this.autoAck) setImmediate(() => this.ack(m.request_id as string));
    }
  }
  ack(requestId: string): void {
    const seq = this.unacked.shift();
    if (seq !== undefined) this.emit({ type: 'attachment.ack', request_id: requestId, seq });
  }
  close(): void {}
  on(event: 'message' | 'close', listener: (d: unknown) => void): unknown {
    if (event === 'message') this.msg.push(listener);
    return this;
  }
  emit(m: object): void {
    for (const l of this.msg) l(JSON.stringify(m));
  }
  hello(proto: number): void {
    this.emit({ type: 'hello', proto, vibem_version: '0.4.0', arch: 'arm64' });
  }
  of(type: string): Record<string, unknown>[] {
    return this.sent.filter((m) => m.type === type);
  }
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};
const until = async (check: () => boolean) => {
  for (let i = 0; i < 2000 && !check(); i++) await new Promise((r) => setImmediate(r));
  expect(check()).toBe(true);
};

const RUN_ID = '01M8A0000000000000000000R1';
const ARTIFACT = '01M8A0000000000000000000A1';
const RUN = {
  id: RUN_ID,
  project_id: '01M8A0000000000000000000P1',
  project_slug: 'alpha',
  mode: 'dev',
  provider: 'claude',
  model: 'claude-opus-5-5',
  effort: 'medium',
  as_root: false,
  prompt: 'hello',
  resume_session: null,
  branch: 'vibem/run-x',
  max_run_minutes: 60,
  resources: { mem_limit_mb: 1024, cpus: 1, pids: 256 },
  network: { policy: 'full', allow: [] },
  account: null,
  repos: [],
} as unknown as NodeRunStartMessage['run'];

/** A file of `size` bytes in 64 KiB parts, as a store would stream it. */
async function* content(size: number): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < size; at += 65_536) {
    yield Buffer.alloc(Math.min(65_536, size - at), at % 251);
  }
}

let mdb: MasterDatabase;
let svc: NodeService;
let asked: [string, string, string][];

beforeEach(() => {
  mdb = memoryDb();
  asked = [];
  svc = new NodeService({
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    events: new EventBus({ repos: mdb.repos }),
    helloTimeoutMs: 60_000,
    attachmentContent: (nodeId, runId, artifactId) => {
      asked.push([nodeId, runId, artifactId]);
      if (artifactId !== ARTIFACT) return Promise.reject(HttpError.notFound('attachment not found for this run'));
      return Promise.resolve(content(3 * ATTACHMENT_CHUNK_BYTES + 1000));
    },
  });
});
afterEach(() => {
  svc.stop();
  mdb.close();
});

async function connect(proto: number): Promise<{ id: string; sock: FakeSocket }> {
  const node = mdb.repos.nodes.create({ name: `n${proto}`, arch: 'arm64' });
  const sock = new FakeSocket();
  svc.attach(node.id, sock);
  sock.hello(proto);
  await flush();
  return { id: node.id, sock };
}

describe('attachment streams to nodes (task VM-2106)', () => {
  it('streams an artifact in acknowledged chunks within the window and ends with its size', async () => {
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(ATTACHMENT_STREAM_PROTOCOL);
    const { id, sock } = await connect(PROTOCOL_VERSION);
    sock.autoAck = false;
    sock.emit({ type: 'attachment.fetch', request_id: 'a1', run_id: RUN_ID, artifact_id: ARTIFACT });
    // Without acknowledgements the master stops at the window.
    await until(() => sock.of('attachment.chunk').length === ATTACHMENT_STREAM_WINDOW);
    await flush();
    expect(sock.of('attachment.chunk')).toHaveLength(ATTACHMENT_STREAM_WINDOW);
    expect(sock.of('attachment.end')).toHaveLength(0);
    sock.autoAck = true;
    for (let i = 0; i < ATTACHMENT_STREAM_WINDOW; i++) sock.ack('a1');
    await until(() => sock.of('attachment.end').length === 1);
    expect(asked).toEqual([[id, RUN_ID, ARTIFACT]]);
    const chunks = sock.of('attachment.chunk');
    expect(chunks.map((c) => c.seq)).toEqual(chunks.map((_, i) => i));
    expect(sock.maxUnacked).toBeLessThanOrEqual(ATTACHMENT_STREAM_WINDOW);
    const bytes = Buffer.concat(chunks.map((c) => Buffer.from(c.data as string, 'base64')));
    expect(bytes.length).toBe(3 * ATTACHMENT_CHUNK_BYTES + 1000);
    expect(chunks.every((c) => Buffer.from(c.data as string, 'base64').length <= ATTACHMENT_CHUNK_BYTES)).toBe(true);
    expect(Buffer.compare(bytes, Buffer.concat(await collect(content(bytes.length))))).toBe(0);
    expect(sock.of('attachment.end')[0]).toEqual({
      type: 'attachment.end',
      request_id: 'a1',
      ok: true,
      size: bytes.length,
    });
  });

  it('answers a refused fetch with an error end, nothing sent', async () => {
    const { sock } = await connect(PROTOCOL_VERSION);
    sock.emit({
      type: 'attachment.fetch',
      request_id: 'a2',
      run_id: RUN_ID,
      artifact_id: '01M8A0000000000000000000A9',
    });
    await until(() => sock.of('attachment.end').length === 1);
    expect(sock.of('attachment.chunk')).toHaveLength(0);
    expect(sock.of('attachment.end')[0]).toMatchObject({
      ok: false,
      error: { code: 'not_found', message: 'attachment not found for this run' },
    });
  });

  it('a protocol-48 node gets no large task files and is refused a large message attachment', async () => {
    const big = { path: 'attachments/task-VM-7/big.log', mime: 'text/plain', kind: 'file' as const, size: 5_000_000 };
    const small = { path: 'attachments/task-VM-7/a.log', mime: 'text/plain', kind: 'file' as const, data: 'aGk=' };
    const current = await connect(PROTOCOL_VERSION);
    await svc.startRun(current.id, { ...RUN, attachments: [small, { ...big, artifact_id: ARTIFACT }] });
    expect((current.sock.of('run.start')[0]!.run as NodeRunStartMessage['run']).attachments).toHaveLength(2);
    if (ATTACHMENT_STREAM_PROTOCOL - 1 < PROTOCOL_VERSION - 1) return;
    const old = await connect(ATTACHMENT_STREAM_PROTOCOL - 1);
    await svc.startRun(old.id, { ...RUN, attachments: [small, { ...big, artifact_id: ARTIFACT }] });
    expect((old.sock.of('run.start')[0]!.run as NodeRunStartMessage['run']).attachments!.map((a) => a.path)).toEqual([
      small.path,
    ]);
    const message = { ...big, path: 'attachments/2026-12-15/120000-big.log', artifact_id: ARTIFACT };
    await expect(svc.runInput(old.id, RUN_ID, 'see the log', [message])).rejects.toThrow(/large attachments/);
    expect(old.sock.of('run.input')).toHaveLength(0);
  });
});

async function collect(it: AsyncIterable<Uint8Array>): Promise<Buffer[]> {
  const out: Buffer[] = [];
  for await (const part of it) out.push(Buffer.from(part));
  return out;
}
