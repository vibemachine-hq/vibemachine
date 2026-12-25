// Task VM-2106: a large attachment comes without `data`; the node streams it from the master (`attachment.fetch`,
// chunks acknowledged once written) into the workspace file and never holds it whole.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ATTACHMENT_STREAM_PROTOCOL } from '@vibem/shared/node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeAgent, type WebSocketLike } from './agent.js';
import { saveAttachments } from './attachments.js';

class FakeSocket implements WebSocketLike {
  readyState = 0;
  onopen: WebSocketLike['onopen'] = null;
  onmessage: WebSocketLike['onmessage'] = null;
  onclose: WebSocketLike['onclose'] = null;
  onerror: WebSocketLike['onerror'] = null;
  sent: Record<string, unknown>[] = [];
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    this.readyState = 3;
  }
  emit(m: object): void {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
}

const RUN = '01JQ00000000000000000000B2';
const ART = '01JQ00000000000000000000A1';
const tick = () => new Promise((r) => setImmediate(r));

function connected(proto = ATTACHMENT_STREAM_PROTOCOL): { agent: NodeAgent; sock: FakeSocket } {
  let sock!: FakeSocket;
  const agent = new NodeAgent({
    master: 'http://127.0.0.1:3117',
    token: 'vbm_x',
    hello: () => ({ active_runs: [] }) as never,
    heartbeat: () => ({}) as never,
    connect: () => (sock = new FakeSocket()),
  });
  agent.start();
  sock.readyState = 1;
  sock.onopen?.({});
  sock.emit({
    type: 'welcome',
    node_id: '01JQ0000000000000000000001',
    name: 'deck',
    proto,
    heartbeat_interval_ms: 0,
    at: new Date().toISOString(),
  });
  return { agent, sock };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-att-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs `fn` while one `write()` of a file takes only half of its bytes, as on a disk that runs full. */
async function withShortWrites(dir: string, fn: () => Promise<void>): Promise<void> {
  const fh = await open(join(dir, 'probe'), 'w');
  const proto = Object.getPrototypeOf(fh) as { write: (data: Uint8Array) => Promise<unknown> };
  await fh.close();
  const write = proto.write;
  proto.write = function (data) {
    return write.call(this, data.subarray(0, data.byteLength >> 1));
  };
  try {
    await fn();
  } finally {
    proto.write = write;
  }
}

describe('streamed attachments on the node (task VM-2106)', () => {
  it('the agent asks for the artifact and acknowledges each chunk only after it was consumed', async () => {
    const { agent, sock } = connected();
    const got: string[] = [];
    const reading = (async () => {
      for await (const chunk of agent.fetchAttachment(RUN, ART)) {
        got.push(Buffer.from(chunk).toString());
        // Nothing of this chunk is acknowledged while the consumer still writes it.
        expect(sock.sent.filter((m) => m.type === 'attachment.ack')).toHaveLength(got.length - 1);
        await tick();
      }
    })();
    await tick();
    const fetch = sock.sent.find((m) => m.type === 'attachment.fetch')!;
    expect(fetch).toMatchObject({ run_id: RUN, artifact_id: ART });
    const id = fetch.request_id as string;
    sock.emit({ type: 'attachment.chunk', request_id: id, seq: 0, data: Buffer.from('hello ').toString('base64') });
    sock.emit({ type: 'attachment.chunk', request_id: id, seq: 1, data: Buffer.from('world').toString('base64') });
    await tick();
    sock.emit({ type: 'attachment.end', request_id: id, ok: true, size: 11 });
    await reading;
    expect(got.join('')).toBe('hello world');
    expect(sock.sent.filter((m) => m.type === 'attachment.ack').map((m) => m.seq)).toEqual([0, 1]);
    agent.stop();
  });

  it('a refusal, a short stream and an old master fail the fetch', async () => {
    const { agent, sock } = connected();
    const drain = async (it: AsyncIterable<Uint8Array>) => {
      for await (const _ of it) void _;
    };
    const refused = drain(agent.fetchAttachment(RUN, ART));
    await tick();
    const id = sock.sent.find((m) => m.type === 'attachment.fetch')!.request_id;
    sock.emit({ type: 'attachment.end', request_id: id, ok: false, error: { code: 'not_found', message: 'gone' } });
    await expect(refused).rejects.toThrow('gone');
    const short = drain(agent.fetchAttachment(RUN, ART));
    await tick();
    const id2 = sock.sent.filter((m) => m.type === 'attachment.fetch')[1]!.request_id;
    sock.emit({ type: 'attachment.chunk', request_id: id2, seq: 0, data: Buffer.from('abc').toString('base64') });
    sock.emit({ type: 'attachment.end', request_id: id2, ok: true, size: 10 });
    await expect(short).rejects.toThrow(/incomplete \(3 of 10 bytes\)/);
    agent.stop();
    const old = connected(ATTACHMENT_STREAM_PROTOCOL - 1);
    await expect(drain(old.agent.fetchAttachment(RUN, ART))).rejects.toThrow(/cannot stream attachments/);
    old.agent.stop();
  });

  it('saveAttachments streams a data-less file into the workspace; a broken stream leaves nothing', async () => {
    const ws = join(dir, 'ws');
    mkdirSync(ws);
    const parts = [Buffer.alloc(300_000, 0x61), Buffer.alloc(300_000, 0x62)];
    const asked: string[] = [];
    const fetch = (id: string) => {
      asked.push(id);
      return (async function* () {
        yield* parts;
      })();
    };
    const big = { path: 'attachments/2026-12-15/120000-big.log', mime: 'text/plain', kind: 'file' as const };
    const saved = await saveAttachments(ws, [{ ...big, size: 600_000, artifact_id: ART }], fetch);
    expect(saved).toEqual({ images: [], saved: [big.path], failed: [] });
    expect(asked).toEqual([ART]);
    expect(readFileSync(join(ws, big.path)).equals(Buffer.concat(parts))).toBe(true);
    // The same message again (a resume): the file is there with its size, nothing is fetched.
    const again = await saveAttachments(ws, [{ ...big, size: 600_000, artifact_id: ART }], fetch);
    expect(again.saved).toEqual([big.path]);
    expect(asked).toHaveLength(1);

    const broken = { ...big, path: 'attachments/2026-12-15/120001-cut.log', size: 1000, artifact_id: ART };
    const cut = await saveAttachments(ws, [broken], () =>
      (async function* () {
        yield Buffer.alloc(10);
        throw new Error('the connection to the master closed during the attachment');
      })(),
    );
    expect(cut.failed).toEqual([
      { path: broken.path, error: 'the connection to the master closed during the attachment' },
    ]);
    expect(existsSync(join(ws, broken.path))).toBe(false);
    // Without a way to fetch (an older agent) the file is reported, not saved.
    const none = await saveAttachments(ws, [{ ...broken, path: 'attachments/2026-12-15/120002-x.log' }]);
    expect(none.failed[0]!.error).toMatch(/cannot fetch large attachments/);
  });

  it('a write that takes only a part of a chunk does not cut the file short (VM-2442)', async () => {
    const data = Buffer.alloc(300_000, 'x');
    const path = 'attachments/2026-12-24/120000-a.log';
    const file = { path, mime: 'text/plain', kind: 'file' as const, size: data.length, artifact_id: ART };
    await withShortWrites(dir, async () => {
      const saved = await saveAttachments(dir, [file], () =>
        (async function* () {
          yield await Promise.resolve(data);
        })(),
      );
      expect(saved.saved).toEqual([path]);
    });
    expect(readFileSync(join(dir, path)).length).toBe(data.length);
  });
});
