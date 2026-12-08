// `vibem system history` and `vibem system logs [-f] [--tail n] [--level l]` (task VM-892): the master's own history
// and recent log, for the owner and the global controller instead of sampling /proc through node exec.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MasterLogRing } from '../../master/src/observability/master-log.js';
import { bucketStart } from '../../master/src/nodes/resource-history.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
const ring = new MasterLogRing();

beforeAll(async () => {
  m = await startTestMaster({ logRing: ring });
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 30));
  }
}

const pino = (time: string, level: number, msg: string, extra: object = {}) =>
  JSON.stringify({ level, time, svc: 'vibem-master', msg, ...extra });

describe('vibem system (task VM-892)', () => {
  it('history prints the buckets with event-loop delay and handles', async () => {
    const now = Date.now();
    m.db.repos.masterSamples.add('1m', bucketStart(now, '1m'), {
      rss_mb: 300,
      heap_used_mb: 120,
      heap_limit_mb: 2048,
      loop_p50_ms: 10.5,
      loop_p99_ms: 40,
      handles: 25,
    });
    m.db.repos.masterSamples.add('1m', bucketStart(now, '1m'), {
      rss_mb: 500,
      loop_p50_ms: 11.5,
      loop_p99_ms: 80,
      handles: 35,
    });
    const r = await vibem(['system', 'history']);
    expect(r.code, r.err.join('\n')).toBe(0);
    expect(r.out[0]).toMatch(/^master by 1m since /);
    expect(r.out[1]).toContain('loop p50/p99/max ms');
    expect(r.out[2]).toMatch(/400\/500 .* 11\.0\/60\.0\/80\.0 +30\/35$/);
    const json = JSON.parse((await vibem(['system', 'history', '--json'])).out.join('\n'));
    expect(json.samples[0]).toMatchObject({ loop_p50_ms: 11, loop_p99_ms: 60, loop_p99_max_ms: 80, handles_max: 35 });
    expect((await vibem(['system', 'history', '--by', '5m'])).code).toBe(2);
  });

  it('logs prints the recent lines with --tail and --level and follows with -f', async () => {
    ring.push(pino('2026-12-08T10:00:00.000Z', 30, 'master listening', { port: 3100 }));
    ring.push(pino('2026-12-08T10:00:01.000Z', 40, 'node pi5 disconnected'));
    ring.push(pino('2026-12-08T10:00:02.000Z', 50, 'push failed'));
    const all = await vibem(['system', 'logs', '--level', 'info', '--tail', '3']);
    expect(all.code, all.err.join('\n')).toBe(0);
    expect(all.out.slice(-3)).toEqual([
      '2026-12-08T10:00:00.000Z  INFO   master listening {"port":3100}',
      '2026-12-08T10:00:01.000Z  WARN   node pi5 disconnected',
      '2026-12-08T10:00:02.000Z  ERROR  push failed',
    ]);
    expect((await vibem(['system', 'logs', '--level', 'error'])).out).toEqual([
      '2026-12-08T10:00:02.000Z  ERROR  push failed',
    ]);
    const json = JSON.parse((await vibem(['system', 'logs', '-n', '1', '--json'])).out.join('\n'));
    expect(json).toMatchObject({ keep: 1000, lines: [{ level: 'error', text: 'push failed' }] });
    expect((await vibem(['system', 'logs', '--level', 'debug'])).code).toBe(2);
    expect((await vibem(['system', 'logs', '--tail', '1001'])).code).toBe(2);
    expect((await vibem(['system', 'logs', '-f', '--json'])).code).toBe(2);

    const following = vibem(['system', 'logs', '-f', '--tail', '1']);
    await until(() => ring.followers === 1);
    ring.push(pino('2026-12-08T10:00:03.000Z', 30, 'gc finished'));
    await new Promise((r) => setTimeout(r, 200));
    ring.close();
    const followed = await following;
    expect(followed.code, followed.err.join('\n')).toBe(0);
    expect(followed.out).toEqual([
      '2026-12-08T10:00:02.000Z  ERROR  push failed',
      '2026-12-08T10:00:03.000Z  INFO   gc finished',
    ]);
    expect(followed.err).toEqual(['the follow ended (the master restarted)']);
  }, 30_000);
});
