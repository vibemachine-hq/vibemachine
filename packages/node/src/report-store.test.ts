// Run reports kept on disk until the master confirms them (VM-2286).
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { NodeRunExitMessage } from '@vibem/shared';
import { NodeAgent, type WebSocketLike } from './agent.js';
import { ReportStore } from './report-store.js';
import { TranscriptSpool } from './spool.js';

const RUN = '01JQ00000000000000000000B2';
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-reports-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const exit = (reason: string, at = new Date()): NodeRunExitMessage => ({
  type: 'run.exit',
  run_id: RUN,
  outcome: 'succeeded',
  reason,
  exit_code: 0,
  oom: false,
  killed: false,
  at: at.toISOString(),
});

it('keeps the newest report of a run; confirming the one it replaced removes nothing', () => {
  const store = new ReportStore(dir);
  const [first, second] = [exit('first'), exit('second')];
  store.put(first);
  store.put(second);
  store.drop(first);
  expect(new ReportStore(dir).load(Date.now())).toEqual([second]);
  store.drop(second);
  expect(readdirSync(dir)).toEqual([]);
});

it('drops broken files and reports older than 7 days', () => {
  new ReportStore(dir).put(exit('old', new Date(Date.now() - 8 * 86_400_000)));
  writeFileSync(join(dir, '01JQ00000000000000000000C3.exit.json'), '{');
  expect(new ReportStore(dir).load(Date.now())).toEqual([]);
  expect(readdirSync(dir)).toEqual([]);
});

/** A connected agent on the spool in `dir`; `say` is the master talking. */
function connected() {
  const sent: { type: string }[] = [];
  const ws: WebSocketLike = {
    readyState: 1,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: (d) => void sent.push(JSON.parse(d) as { type: string }),
    close: () => undefined,
  };
  const agent = new NodeAgent({
    master: 'http://127.0.0.1:3117',
    token: 'vbm_x', // secret-scan: allow (fake)
    hello: () => ({ active_runs: [] }) as never,
    heartbeat: () => ({}) as never,
    connect: () => ws,
    runs: { start: () => Promise.resolve() } as never,
    spool: new TranscriptSpool(dir),
  });
  const say = (msg: object) => ws.onmessage?.({ data: JSON.stringify(msg) });
  agent.start();
  ws.onopen?.({});
  say({
    type: 'welcome',
    node_id: '01JQ0000000000000000000001',
    name: 'pi',
    proto: 49,
    heartbeat_interval_ms: 60_000,
    at: new Date().toISOString(),
  });
  return { agent, sent, say };
}
const left = () => new ReportStore(join(dir, 'reports')).load(Date.now());

it('an exit stays on disk until the master acknowledges a later heartbeat', async () => {
  const one = connected();
  one.agent.reportRun(exit('done'));
  expect(left()).toHaveLength(1);
  one.agent.stop();
  // The next process sends it at its welcome, before its first heartbeat; that one's ack confirms it.
  const two = connected();
  expect(two.sent.find((m) => m.type === 'hello')).toMatchObject({ active_runs: [RUN] });
  expect(two.sent.filter((m) => m.type === 'run.exit')).toHaveLength(1);
  await expect.poll(() => two.sent.some((m) => m.type === 'heartbeat')).toBe(true);
  expect(left()).toHaveLength(1);
  two.say({ type: 'heartbeat.ack', at: new Date().toISOString() });
  expect(left()).toEqual([]);
  two.agent.stop();
});
