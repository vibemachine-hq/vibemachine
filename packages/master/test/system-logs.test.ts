// GET /system/logs (task VM-892): the master's own recent log from the logger's in-memory ring, redacted, owner and
// global controller only; `follow=true` streams new lines.
import type { MasterLogs, NodeLogLine } from '@vibem/shared';
import type { FastifyInstance } from 'fastify';
import { get, type IncomingMessage } from 'node:http';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { createLogger } from '../src/logger.js';
import { MasterLogRing } from '../src/observability/master-log.js';
import { Redactor } from '../src/redact.js';
import { memoryDb } from './db.js';
import { listenOnTestPort } from './ports.js';

let db: MasterDatabase;
let app: FastifyInstance;
afterEach(async () => {
  await app?.close();
  db?.close();
});

async function start() {
  db = memoryDb();
  const tokens = new TokenService({ repos: db.repos });
  const owner = tokens.create({ scope: 'owner' }).secret;
  const global = tokens.create({ scope: 'controller:global' }).secret;
  const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
  const ctl = tokens.create({ scope: `controller:${project.id}` }).secret;
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'claude',
    model: 'm',
    effort: 'low',
    status: 'running',
  } as never);
  const runToken = tokens.create({ scope: `run:${run.id}` }).secret;
  const redactor = new Redactor();
  const ring = new MasterLogRing({ redact: (t) => redactor.redactString(t) });
  // The real logger writes to the ring (stdout replaced by a sink); request logs are off.
  const logger = createLogger({
    level: 'info',
    redactor,
    ring,
    destination: new Writable({ write: (_c, _e, cb) => cb() }) as never,
  });
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: logger as never,
    db,
    tokens,
    redactor,
    logRing: ring,
  });
  const get = async (url: string, token = owner) => {
    const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
    return { status: res.statusCode, body: res.json() as MasterLogs };
  };
  return { get, owner, global, ctl, runToken, logger, redactor, ring };
}

describe('GET /system/logs (VM-892)', () => {
  it("returns the master's recent lines, redacted, by level and tail; owner and global controller only", async () => {
    const { get, global, ctl, runToken, logger } = await start();
    logger.info({ job: 'gc' }, 'gc finished');
    logger.warn('node pi5 disconnected');
    logger.error('push failed');
    const res = await get('/api/v1/system/logs');
    expect(res.status).toBe(200);
    const texts = res.body.lines.map((l) => l.text);
    expect(texts).toContain('gc finished {"job":"gc"}');
    expect(res.body.lines.find((l) => l.text === 'node pi5 disconnected')?.level).toBe('warn');
    expect(res.body.keep).toBe(1000);
    const warn = (await get('/api/v1/system/logs?level=warn')).body.lines;
    expect(new Set(warn.map((l) => l.level))).toEqual(new Set(['warn', 'error']));
    expect(warn.map((l) => l.text)).toEqual(expect.arrayContaining(['node pi5 disconnected', 'push failed']));
    expect((await get('/api/v1/system/logs?tail=1')).body.lines).toHaveLength(1);
    expect((await get('/api/v1/system/logs?tail=0')).status).toBe(400);
    expect((await get('/api/v1/system/logs', global)).status).toBe(200);
    expect((await get('/api/v1/system/logs', ctl)).status).toBe(403);
    expect((await get('/api/v1/system/logs', runToken)).status).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/v1/system/logs' })).statusCode).toBe(401);
  });

  it('redacts a secret the vault learnt after the line was logged', async () => {
    const { get, logger, redactor } = await start();
    logger.info('deploy key is hunter2-secret-value');
    redactor.addSecret('hunter2-secret-value');
    const lines = (await get('/api/v1/system/logs')).body.lines;
    const line = lines.find((l) => l.text.startsWith('deploy key is'));
    expect(line?.text).not.toContain('hunter2-secret-value');
  });

  it('follow=true streams the last lines, then new ones, until the client hangs up', async () => {
    const { owner, logger, ring } = await start();
    logger.info('before the follow');
    const port = await listenOnTestPort((p) => app.listen({ port: p, host: '127.0.0.1' }));
    let text = '';
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = get(
        `http://127.0.0.1:${port}/api/v1/system/logs?follow=true&tail=20`,
        { headers: { authorization: `Bearer ${owner}` } },
        resolve,
      );
      req.on('error', reject);
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/x-ndjson');
    res.setEncoding('utf8');
    const lines = () =>
      text
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as NodeLogLine);
    const until = (pred: () => boolean) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (!pred()) return;
          res.off('data', onData);
          resolve();
        };
        const onData = (chunk: string) => {
          text += chunk;
          check();
        };
        res.on('data', onData);
        check();
      });
    await until(() => lines().some((l) => l.text === 'before the follow'));
    logger.warn('while following');
    await until(() => lines().some((l) => l.text === 'while following'));
    expect(lines().find((l) => l.text === 'while following')?.level).toBe('warn');
    expect(ring.followers).toBe(1);
    // The client hangs up: the follower goes and the server holds no connection.
    res.destroy();
    for (let i = 0; i < 50 && ring.followers > 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(ring.followers).toBe(0);
  });
});
