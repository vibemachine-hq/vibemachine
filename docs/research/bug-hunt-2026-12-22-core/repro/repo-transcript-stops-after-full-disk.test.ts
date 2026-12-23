// VM-2222: one transcript write that fails on the master (a full disk) ends the transcript of that run for good. The
// master acknowledges the batch it could not store, so the node drops it; but the store still waits for the first
// entry of that batch and refuses every later one as a gap, also when the disk has room again. The same happens when
// the master's machine loses power: lines it had acknowledged but the disk had not written yet are gone.
// Expected: what the agent does afterwards is stored. NodeService: a batch that cannot be stored is
// "Reported, acknowledged and dropped"; TranscriptService: "gap: the node replays from the ack".
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROTOCOL_VERSION } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { NodeService, type NodeSocket } from '../../../../packages/master/src/nodes/service.js';
import { TranscriptService } from '../../../../packages/master/src/transcripts/service.js';
import { FileTranscriptStore } from '../../../../packages/master/src/transcripts/store.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { TranscriptSpool } from '../../../../packages/node/src/spool.js';

let dir: string;
let mdb: MasterDatabase;
let svc: NodeService;
let store: FileTranscriptStore;
let spool: TranscriptSpool;
let diskFull: boolean;
let nodeId: string;
let runId: string;
let deliver: (m: object) => void;
let acks: number[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-hunt-full-'));
  mdb = memoryDb();
  [diskFull, acks] = [false, []];
  nodeId = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' }).id;
  const project = mdb.repos.projects.create({ slug: 'demo', name: 'Demo' });
  runId = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    node_id: nodeId,
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  }).id;
  await boot();
  spool = new TranscriptSpool(join(dir, 'spool'));
  await spool.load();
});
afterEach(() => {
  svc.stop();
  mdb.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Starts the master (again) on the transcripts it finds; the node connects. */
async function boot(): Promise<void> {
  store = new FileTranscriptStore(join(dir, 'transcripts'));
  const write = store.append.bind(store);
  store.append = (id, entries) => {
    if (diskFull) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    write(id, entries);
  };
  svc = new NodeService({
    db: mdb,
    tokens: new TokenService({ repos: mdb.repos }),
    helloTimeoutMs: 60_000,
    transcripts: new TranscriptService({ repos: mdb.repos, store }),
    onError: () => undefined,
  });
  const socket: NodeSocket = {
    send: (data) => {
      const m = JSON.parse(data) as { type: string; seq: number };
      if (m.type === 'run.ack') acks.push(m.seq);
    },
    close: () => undefined,
    on: (event: string, listener: (d: unknown) => void) => {
      if (event === 'message') deliver = (m) => listener(JSON.stringify(m));
    },
  } as NodeSocket;
  svc.attach(nodeId, socket);
  deliver({
    type: 'hello',
    proto: PROTOCOL_VERSION,
    vibem_version: '0.4.0',
    arch: 'amd64',
    active_runs: [runId],
  });
  await settle();
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

/** The agent prints a line: the node spools it, sends everything not acknowledged and takes the master's answer. */
async function say(line: string): Promise<void> {
  await spool.append(runId, line, [{ kind: 'text', text: line }]);
  const entries = await spool.pendingAfter(runId, 0);
  deliver({ type: 'run.event', run_id: runId, entries });
  await settle();
  for (const seq of acks.splice(0)) await spool.ack(runId, seq);
}
const stored = () => store.read(runId, 0, 100).map((e) => e.line);

describe('the transcript of a run', () => {
  it('goes on after the disk of the master was full for a moment', async () => {
    await say('before');
    diskFull = true;
    await say('while full');
    diskFull = false;
    await say('after 1');
    await say('after 2');
    expect(stored()).toEqual(expect.arrayContaining(['before', 'after 1', 'after 2']));
  });

  it('goes on after a power loss of the master that took the last acknowledged line', async () => {
    await say('before');
    await say('acknowledged, not on disk yet');
    svc.stop();
    const file = join(dir, 'transcripts', `${runId}.jsonl`);
    writeFileSync(file, `${readFileSync(file, 'utf8').split('\n')[0]}\n`);
    await boot();
    await say('after 1');
    await say('after 2');
    expect(stored()).toEqual(expect.arrayContaining(['before', 'after 1', 'after 2']));
  });

  it('control: a restart of the master changes nothing', async () => {
    await say('before');
    svc.stop();
    await boot();
    await say('after 1');
    expect(stored()).toEqual(['before', 'after 1']);
  });

  it('control: without a failed write everything is there', async () => {
    for (const line of ['before', 'after 1', 'after 2']) await say(line);
    expect(stored()).toEqual(['before', 'after 1', 'after 2']);
  });
});
