/**
 * Task VM-2106 acceptance: a large chat attachment goes the whole way — uploaded raw (`UploadStore`), validated and
 * redacted on disk, stored as the run's artifact, streamed over the node channel (`attachment.fetch`, protocol 49)
 * and saved in the session's `attachments/` folder — while the master's and the node's memory stay flat (both sides
 * run in this process: live heap + array buffers, after a forced GC, are sampled throughout). `VIBEM_ATTACHMENT_TEST_MB` sets the size
 * (default 64; the acceptance measurement used 100).
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { DEFAULT_CONFIG, PROTOCOL_VERSION, Redactor } from '@vibem/shared';
import { NodeAgent, saveAttachments, type WebSocketLike } from '@vibem/node';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ArtifactService, LocalArtifactStore } from '../src/artifacts/index.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { EventBus } from '../src/events/index.js';
import { NodeService, type NodeSocket } from '../src/nodes/service.js';
import { attachmentArtifacts, storeAttachments, validateAttachments } from '../src/runs/attachments.js';
import { UploadStore } from '../src/runs/uploads.js';
import { memoryDb } from './db.js';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

const MB = 1024 * 1024;
const SIZE_MB = Number(process.env.VIBEM_ATTACHMENT_TEST_MB ?? 64);
const SECRET = 'ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'; // secret-scan: allow (fake)

/** A log of about `size` bytes made line by line (never held whole), a secret near the end. */
async function* log(size: number): AsyncGenerator<Uint8Array> {
  const line = 'INFO 2026-12-15T12:00:00Z GET /api/v1/runs 200 12ms\n';
  const block = Buffer.from(line.repeat(Math.floor((256 * 1024) / line.length)));
  let sent = 0;
  while (sent + block.length < size) {
    yield block;
    sent += block.length;
  }
  yield Buffer.from(`${SECRET}\nend\n`);
}

let dir: string;
let db: MasterDatabase;
let nodes: NodeService;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vibem-large-att-'));
  db = memoryDb();
});
afterEach(async () => {
  nodes?.stop();
  db.close();
  await rm(dir, { recursive: true, force: true });
});

it(`a ${SIZE_MB} MB chat attachment reaches the session's attachments/ folder with flat memory`, async () => {
  const node = db.repos.nodes.create({ name: 'deck', arch: 'amd64' });
  const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'chat',
    node_id: node.id,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
    task_ids: [],
  } as never);
  const artifacts = new ArtifactService({
    repos: db.repos,
    store: new LocalArtifactStore(join(dir, 'artifacts'), { maxBytes: 200 * MB }),
  });
  const uploads = new UploadStore({ dir: join(dir, 'uploads') });
  nodes = new NodeService({
    db,
    tokens: new TokenService({ repos: db.repos }),
    events: new EventBus({ repos: db.repos }),
    helloTimeoutMs: 60_000,
    attachmentContent: async (_node, runId, id) => {
      const a = db.repos.artifacts.get(id);
      if (!a || a.run_id !== runId) throw new Error('not found');
      return artifacts.content(a);
    },
  });
  // The node channel in one process: the master's socket and the agent's socket hand each other the attachment stream.
  let agentSock!: WebSocketLike & { emit(m: string): void };
  const masterListeners: ((d: unknown) => void)[] = [];
  const masterSock: NodeSocket = {
    send: (data: string) => setImmediate(() => agentSock.emit(data)),
    close: () => undefined,
    on: (event: 'message' | 'close', l: (d: unknown) => void) => {
      if (event === 'message') masterListeners.push(l);
      return masterSock;
    },
  } as NodeSocket;
  const agent = new NodeAgent({
    master: 'http://127.0.0.1:3117',
    token: 'vbm_x',
    hello: () => ({ active_runs: [] }) as never,
    heartbeat: () => ({}) as never,
    connect: () => {
      agentSock = {
        readyState: 1,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: (data: string) => {
          const type = (JSON.parse(data) as { type: string }).type;
          if (type.startsWith('attachment.')) setImmediate(() => masterListeners.forEach((l) => l(data)));
        },
        close: () => undefined,
        emit(m: string) {
          this.onmessage?.({ data: m });
        },
      };
      return agentSock;
    },
  });
  nodes.attach(node.id, masterSock);
  masterListeners.forEach((l) =>
    l(JSON.stringify({ type: 'hello', proto: PROTOCOL_VERSION, vibem_version: '0.5.0', arch: 'amd64' })),
  );
  agent.start();
  agentSock.onopen?.({});
  agentSock.emit(
    JSON.stringify({
      type: 'welcome',
      node_id: node.id,
      name: 'deck',
      proto: PROTOCOL_VERSION,
      heartbeat_interval_ms: 0,
      at: new Date().toISOString(),
    }),
  );

  // Live memory of both sides, sampled while the file travels. Garbage is collected before each sample: how much of it
  // V8 leaves lying around depends on the load and the worker's heap (up to 52 MB seen, VM-3110), not on the code.
  const mem = () => {
    gc();
    const m = process.memoryUsage();
    return m.heapUsed + m.arrayBuffers;
  };
  const base = mem();
  let peak = base;
  // The next sample waits for at least twice what this one took: a fixed interval shorter than a full GC (a big heap, a
  // busy node) ran GCs back to back and starved the transfer until the test timed out (VM-3116).
  let sampler: NodeJS.Timeout;
  const sample = () => {
    const at = performance.now();
    peak = Math.max(peak, mem());
    sampler = setTimeout(sample, Math.max(100, 2 * (performance.now() - at)));
  };
  sampler = setTimeout(sample, 100);
  const started = Date.now();

  const staged = await uploads.put({
    name: 'server.log',
    mime: 'text/plain',
    data: log(SIZE_MB * MB),
    maxBytes: 100 * MB,
    limitLabel: '100 MB',
    actor: 'owner',
  });
  const redactor = new Redactor();
  const limits = { ...DEFAULT_CONFIG.attachments, file_max_mb: 100, total_max_mb: 200 };
  const valid = await validateAttachments(
    [{ name: 'server.log', mime: 'text/plain', upload_id: staged.id }],
    limits,
    (t) => redactor.redactString(t),
    new Date(),
    { upload: (id) => uploads.get(id, 'owner'), tempPath: (s) => uploads.tempPath(s) },
  );
  const prepared = await storeAttachments(run as never, valid, attachmentArtifacts(artifacts), 'owner');
  const [att] = prepared.node;
  expect(att!.data).toBeUndefined();
  const ws = join(dir, 'ws');
  await mkdir(ws);
  const saved = await saveAttachments(ws, prepared.node, (id) => agent.fetchAttachment(run.id, id));
  clearTimeout(sampler);
  peak = Math.max(peak, mem());
  const seconds = (Date.now() - started) / 1000;

  expect(saved.failed).toEqual([]);
  const file = join(ws, att!.path);
  const record = db.repos.artifacts.get(att!.artifact_id!)!;
  expect((await stat(file)).size).toBe(record.size);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  expect(hash.digest('hex')).toBe(record.sha256);
  const tail = (await readFile(file)).subarray(-200).toString();
  expect(tail).not.toContain('sk-ant-api03');
  expect(tail.endsWith('end\n')).toBe(true);
  const growthMb = (peak - base) / MB;
  console.log(
    `VM-2106: ${SIZE_MB} MB attachment: upload → validate/redact → artifact → node channel → workspace in ` +
      `${seconds.toFixed(1)} s; live heap + array buffers grew at most ${growthMb.toFixed(1)} MB`,
  );
  // Whole-file buffering would grow memory by at least the file (its base64: more). Streaming keeps 10–35 MB live.
  expect(growthMb).toBeLessThan(Math.max(40, SIZE_MB * 0.4));
  agent.stop();
}, 120_000);
