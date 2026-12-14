// Backend bug hunt (VM-1223), security: a run token subscribed to the events WebSocket (`GET /api/v1/events`) must not
// receive the live transcript (`run.event`) of a run the direct reads refuse it. Since VM-1773 every run reads the runs
// of its project; a config layer's deny of `runs.read` closes them (`GET /runs/:id/transcript` 403), and the stream
// follows (events/ws.ts runReadFilter).
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { TokenService } from '../auth/tokens.js';
import type { MasterDatabase } from '../db/index.js';
import { loadEnv } from '../env.js';
import { memoryDb } from '../../test/db.js';
import { listenOnTestPort } from '../../test/ports.js';

let db: MasterDatabase;
let app: FastifyInstance & { transcripts?: { ingest: (...a: unknown[]) => unknown } };
let devSecret: string;
let nodeId: string;
let otherRunId: string;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  app = (await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens,
  })) as never;
  const r = db.repos;
  const project = r.projects.create({ slug: 'shop', name: 'Shop' });
  const node = r.nodes.create({ name: 'pi', arch: 'arm64' } as never);
  nodeId = node.id;
  const mine = r.tasks.create({ project_id: project.id, title: 'mine', created_by: 'owner' } as never);
  const theirs = r.tasks.create({ project_id: project.id, title: 'theirs', created_by: 'owner' } as never);
  const mk = (task: string) =>
    r.runs.create({
      project_id: project.id,
      mode: 'dev',
      node_id: node.id,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
      task_ids: [task],
    } as never);
  const dev = mk(mine.id);
  otherRunId = mk(theirs.id).id;
  devSecret = tokens.create({ scope: `run:${dev.id}` }).secret;
  r.projects.update(project.id, { config_overrides: { permissions: { dev: { runs: { read: 'deny' } } } } } as never);
});
afterEach(async () => {
  await app.close();
  db.close();
});

describe('events WebSocket follows the run read rules', () => {
  it('a run transcript refused by GET (runs.read denied) must not stream over /events either', async () => {
    const direct = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${otherRunId}/transcript`,
      headers: { authorization: `Bearer ${devSecret}` },
    });
    expect(direct.statusCode).toBe(403); // the direct read: permission_denied

    const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
    const received: string[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/events?topics=run.event`, {
      headers: { authorization: `Bearer ${devSecret}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('unexpected-response', (_q, res) => resolve(void res));
      ws.on('error', reject);
    });
    ws.on('message', (m) => received.push(String(m)));
    app.transcripts!.ingest(nodeId, otherRunId, [
      {
        seq: 1,
        at: '2026-12-08T10:00:00.000Z',
        line: '{}',
        events: [{ kind: 'text', text: 'PRIVATE-TRANSCRIPT-LINE' }],
      },
    ]);
    await new Promise((r) => setTimeout(r, 300));
    ws.terminate();
    expect(received.join('\n')).not.toContain('PRIVATE-TRANSCRIPT-LINE');
  });
});
