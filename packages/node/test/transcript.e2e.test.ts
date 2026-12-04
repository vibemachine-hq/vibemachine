// Transcript streaming e2e (task 39): a node agent spools run output and streams it to a real master over the node
// channel; the master is killed mid-run and restarted on the same port and data → after the reconnect the transcript
// is complete, in order, without duplicates; the node's spool is emptied once everything is acknowledged.
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunTranscript } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../master/src/app.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import type { MasterDatabase } from '../../master/src/db/index.js';
import { loadEnv } from '../../master/src/env.js';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { createLogger } from '../../master/src/logger.js';
import { Redactor } from '../../master/src/redact.js';
import { FileTranscriptStore } from '../../master/src/transcripts/index.js';
import { memoryDb } from '../../master/test/db.js';
import { freeTestPort } from '../../master/test/ports.js';
import { NodeAgent, TranscriptSpool, joinMaster, nodeHello } from '../src/index.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function startMaster(db: MasterDatabase, tokens: TokenService, store: FileTranscriptStore, port: number) {
  const app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: createLogger({ level: 'silent', redactor: new Redactor() }),
    db,
    tokens,
    git: new FakeGitProvider(),
    transcripts: store,
  });
  // The restart must come back on the same port; another vitest worker may hold it for a moment (task VM-713).
  const until = Date.now() + 15_000;
  for (;;) {
    try {
      await app.listen({ port, host: '127.0.0.1' });
      return app;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || Date.now() > until) throw err;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

describe('run transcripts over the node channel (task 39)', () => {
  it('master killed mid-run → transcript complete after reconnect, no duplicates; spool emptied', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'vibem-transcript-e2e-'));
    cleanups.push(() => rm(tmp, { recursive: true, force: true }));
    const db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    const owner = tokens.create({ scope: 'owner' }).secret;
    const store = new FileTranscriptStore(join(tmp, 'master', 'transcripts'));
    const port = await freeTestPort(3111);
    let app = await startMaster(db, tokens, store, port);
    cleanups.push(async () => {
      await app.close();
      db.close();
    });
    const url = `http://127.0.0.1:${port}`;

    const join_ = app.nodes!.createJoinToken({ name: 'pi' });
    const joined = await joinMaster({ master: url, joinToken: join_.secret, name: 'pi', hello: nodeHello() });
    const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      node_id: joined.node.id,
      provider: 'claude',
      model: 'haiku',
      effort: 'low',
    });
    const spoolDir = join(tmp, 'node-spool');
    const agent = new NodeAgent({
      master: url,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({ at: new Date().toISOString() }) as never,
      spool: new TranscriptSpool(spoolDir),
      initialBackoffMs: 50,
      maxBackoffMs: 200,
    });
    agent.start();
    cleanups.push(() => agent.stop());
    await until(() => agent.state === 'connected');

    const emit = (n: number) =>
      agent.runEvent(
        run.id,
        `{"line":${n}}`,
        n === 1 ? [{ kind: 'session', sessionId: 'S-1' }] : [{ kind: 'text', text: `t${n}` }],
      );
    for (let n = 1; n <= 5; n++) await emit(n);
    await until(() => store.lastSeq(run.id) === 5);

    // Kill the master mid-run; the run keeps producing output.
    await app.close();
    for (let n = 6; n <= 12; n++) await emit(n);
    // Disconnected (connecting/waiting alternate while the master is down).
    await until(() => agent.state !== 'connected');
    app = await startMaster(db, tokens, store, port);
    await until(() => agent.state === 'connected' && store.lastSeq(run.id) === 12);
    for (let n = 13; n <= 15; n++) await emit(n);
    await agent.closeRun(run.id);
    await until(() => store.lastSeq(run.id) === 15);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${run.id}/transcript`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    const page = res.json() as RunTranscript;
    expect(page.items.map((i) => i.seq)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    expect(page.last_seq).toBe(15);
    expect(page.next_after_seq).toBeNull();
    expect(db.repos.runs.get(run.id)).toMatchObject({
      session_ref: 'S-1',
      transcript_ref: `transcripts/${run.id}.jsonl`,
    });
    const raw = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${run.id}/transcript?format=raw&after_seq=13`,
      headers: { authorization: `Bearer ${owner}` },
    });
    expect((raw.json() as RunTranscript).items).toEqual([
      expect.objectContaining({ seq: 14, line: '{"line":14}' }),
      expect.objectContaining({ seq: 15, line: '{"line":15}' }),
    ]);
    // Everything acknowledged and the run closed → the node spool is empty.
    await until(async () => (await readdir(spoolDir)).length === 0);
  }, 90_000);
});
