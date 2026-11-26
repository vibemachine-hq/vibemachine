// Live run monitor (task 183): a real master and a node agent built with `nodeCapabilities` whose Docker engine is
// faked — `GET /runs/:id/monitor` returns the run's processes (a background dev server flagged), its listening port with
// a preview link, a child container and the last tool call from the transcript; finished processes disappear.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunMonitor } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../master/src/app.js';
import { TokenService } from '../../master/src/auth/tokens.js';
import { loadEnv } from '../../master/src/env.js';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { createLogger } from '../../master/src/logger.js';
import { Redactor } from '../../master/src/redact.js';
import { memoryDb } from '../../master/test/db.js';
import { freeTestPort } from '../../master/test/ports.js';
import { NodeAgent, NodeDataDir, joinMaster, nodeCapabilities, nodeHello, type MonitorEngine } from '../src/index.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const stat = (pid: number, comm: string, ppid: number, ticks: number, start: number) =>
  `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 0 0 0 0 0 ${ticks} 0 0 0 20 0 1 0 ${start} 0 0`;
const procs = (withServer: boolean) =>
  [
    '--procs',
    ['1', stat(1, 'tini', 0, 0, 0), '900', '', '/sbin/tini -- claude'].join('\t'),
    ['7', stat(7, 'claude', 1, 100, 100), '100000', '', 'claude -p'].join('\t'),
    ...(withServer
      ? [['55', stat(55, 'node', 1, 50, 2000), '50000', ' 4242', 'node server.js --port 3000'].join('\t')]
      : []),
    '--uptime',
    '60.00 100.00',
    '--tcp',
    ...(withServer
      ? ['   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 4242 1 0']
      : []),
  ].join('\n');

describe('live run monitor (task 183)', () => {
  it('shows processes, a background server with its port and preview, a child container and the last tool', async () => {
    const db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    const owner = tokens.create({ scope: 'owner' }).secret;
    const app = await buildApp({
      env: loadEnv({ VIBEM_ROLE: 'master' }),
      logger: createLogger({ level: 'silent', redactor: new Redactor() }),
      db,
      tokens,
      git: new FakeGitProvider(),
    });
    let port = await freeTestPort(3110);
    for (;;) {
      try {
        await app.listen({ port, host: '127.0.0.1' });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port >= 3119) throw err;
        port = await freeTestPort(port + 1);
      }
    }
    cleanups.push(async () => {
      await app.close();
      db.close();
    });
    const url = `http://127.0.0.1:${port}`;
    const jt = app.nodes!.createJoinToken({ name: 'pi' });
    const joined = await joinMaster({ master: url, joinToken: jt.secret, name: 'pi', hello: nodeHello() });
    const project = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    const run = db.repos.runs.create({
      project_id: project.id,
      mode: 'dev',
      node_id: joined.node.id,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never);

    const texts = [procs(true), procs(false)];
    const engine: MonitorEngine = {
      json: <T>(_m: string, path: string) =>
        Promise.resolve(
          (path.startsWith('/containers/json')
            ? [
                {
                  Id: 'a'.repeat(64),
                  Names: [`/vibem-run-${run.id.toLowerCase()}`],
                  State: 'running',
                  Labels: { 'vibem.run': run.id },
                },
                {
                  Id: 'b'.repeat(64),
                  Names: ['/vibem-test-shop-db'],
                  Image: 'postgres:16',
                  State: 'running',
                  Labels: { 'vibem.run': run.id, 'vibem.kind': 'test_stack' },
                },
              ]
            : {
                memory_stats: { usage: 300 * 1024 * 1024, limit: 1024 * 1024 * 1024 },
                pids_stats: { current: 9 },
              }) as T,
        ),
      exec: () => Promise.resolve(texts.shift() ?? ''),
    };
    const dir = await mkdtemp(join(tmpdir(), 'vibem-monitor-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const agent = new NodeAgent({
      master: url,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({}),
      ...nodeCapabilities({
        dataDir: new NodeDataDir(join(dir, 'node')),
        env: {},
        monitorEngine: engine,
        inventory: () =>
          Promise.resolve({
            collected_at: new Date().toISOString(),
            containers: [],
            images: [],
            volumes: [],
            networks: [],
            truncated: false,
            error: null,
          }),
        dockerActions: () => Promise.resolve({ ok: false, error: { code: 'unsupported', message: 'test' } }),
      }),
      initialBackoffMs: 20,
    });
    cleanups.push(() => agent.stop());
    agent.start();
    await until(() => agent.state === 'connected');
    app.transcripts!.ingest(joined.node.id, run.id, [
      { seq: 1, at: '2026-11-25T12:00:00.000Z', line: '{}', events: [{ kind: 'tool', name: 'Task' }] },
      { seq: 2, at: '2026-11-25T12:00:05.000Z', line: '{}', events: [{ kind: 'tool', name: 'Bash' }] },
    ]);

    const get = async () => {
      const res = await fetch(`${url}/api/v1/runs/${run.id}/monitor`, {
        headers: { authorization: `Bearer ${owner}` },
      });
      return { status: res.status, body: (await res.json()) as RunMonitor };
    };
    const first = await get();
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      node_name: 'pi',
      status: 'running',
      container: { memory_mb: 300, memory_limit_mb: 1024, pids: 9 },
      agent: { last_tool: { name: 'Bash', at: '2026-11-25T12:00:05.000Z' }, subagent_calls: 1 },
      ports: [{ port: 3000, address: '0.0.0.0', pid: 55 }],
      // Origin mode when the master has a preview suffix (sslip.io default), else the sandboxed path (task 294).
      previews: [
        expect.objectContaining({
          port: 3000,
          path: expect.stringMatching(new RegExp(`^/api/v1/preview(-open/${run.id}/3000|/${run.id}/3000/)$`)),
        }),
      ],
      children: [{ name: 'vibem-test-shop-db', kind: 'test_stack' }],
    });
    expect(first.body.processes.map((p) => [p.pid, p.background])).toEqual([
      [1, false],
      [7, false],
      [55, true],
    ]);
    // The server ended: gone from the next snapshot.
    const second = await get();
    expect(second.body.processes.map((p) => p.pid)).toEqual([1, 7]);
    expect(second.body.ports).toEqual([]);
    // Ended runs have no monitor.
    db.repos.runs.update(run.id, { status: 'succeeded' });
    expect((await get()).status).toBe(409);
  });
});
