// Backend bug hunt (VM-1223), security: a dev run token subscribed to the events WebSocket (`GET /api/v1/events`)
// receives the live transcript (`run.event`) of every run of its project, including runs it is not related to. The
// direct reads refuse exactly that: `GET /runs/:id/transcript` of an unrelated run is 403 `run_not_related`
// (SPEC §12 rights table, `runs.read`: "related runs" for dev/test/merge, VM-883). The WebSocket only confines to the
// project (events/ws.ts subscriptionFor), so the per-role read rules are bypassed.
import type { FastifyInstance } from 'fastify';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import WebSocket from '../../../../packages/master/node_modules/ws/index.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { listenOnTestPort } from '../../../../packages/master/test/ports.js';

let db: MasterDatabase;
let app: FastifyInstance & { transcripts?: { ingest: (...a: unknown[]) => unknown } };
let devSecret: string;
let nodeId: string;
let otherRunId: string;

beforeEach(async () => {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  app = (await buildApp({ env: loadEnv({ VIBEM_ROLE: 'master' }), logger: pino({ level: 'silent' }), db, tokens })) as never;
  const r = db.repos;
  const project = r.projects.create({ slug: 'shop', name: 'Shop' });
  const node = r.nodes.create({ name: 'pi', arch: 'arm64' } as never);
  nodeId = node.id;
  const mine = r.tasks.create({ project_id: project.id, title: 'mine', created_by: 'owner' } as never);
  const theirs = r.tasks.create({ project_id: project.id, title: 'theirs', created_by: 'owner' } as never);
  const mk = (task: string) =>
    r.runs.create({ project_id: project.id, mode: 'dev', node_id: node.id, provider: 'claude', model: 'm', effort: 'low', status: 'running', task_ids: [task] } as never);
  const dev = mk(mine.id);
  otherRunId = mk(theirs.id).id;
  devSecret = tokens.create({ scope: `run:${dev.id}` }).secret;
});
afterEach(async () => {
  await app.close();
  db.close();
});

describe('events WebSocket follows the run read rules', () => {
  it('an unrelated run transcript is refused by GET and must not stream over /events either', async () => {
    const direct = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${otherRunId}/transcript`,
      headers: { authorization: `Bearer ${devSecret}` },
    });
    expect(direct.statusCode).toBe(403); // the direct read: run_not_related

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
      { seq: 1, at: '2026-12-08T10:00:00.000Z', line: '{}', events: [{ kind: 'text', text: 'PRIVATE-TRANSCRIPT-LINE' }] },
    ]);
    await new Promise((r) => setTimeout(r, 300));
    ws.terminate();
    expect(received.join('\n')).not.toContain('PRIVATE-TRANSCRIPT-LINE');
  });
});
