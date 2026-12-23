// `codex exec resume` reports `turn.completed.usage` for the whole thread, not for the turn (VM-2252): the run, the usage
// buckets, the account windows and a controller's estimated context count each turn once. The two recorded fixtures are
// one real thread: its first turn, then its resume.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CodexAdapter } from '@vibem/agent-adapters';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { TokenService } from '../src/auth/tokens.js';
import type { MasterDatabase } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';
import { type RunService, sessionContextTokens } from '../src/runs/service.js';
import { memoryDb } from './db.js';

const AT = '2026-12-22T09:59:00.000Z';
const recorded = (name: string) =>
  readFileSync(join(import.meta.dirname, '../../agent-adapters/test/fixtures/codex', `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter(Boolean);
const first = recorded('recorded-tool-call');
const resumed = recorded('recorded-resume');

let db: MasterDatabase;
let app: FastifyInstance;
let seq: number;
beforeEach(async () => {
  db = memoryDb();
  seq = 0;
  app = await buildApp({
    env: loadEnv({ VIBEM_ROLE: 'master' }),
    logger: pino({ level: 'silent' }),
    db,
    tokens: new TokenService({ repos: db.repos }),
    now: () => Date.parse('2026-12-22T10:00:00Z'),
  });
});
afterEach(async () => {
  await app.close();
  db.close();
});

/** A Codex controller run (one `codex exec resume` per message) on an account. */
function setup() {
  const node = db.repos.nodes.create({ name: 'pi', arch: 'arm64', vibem_version: '0.0.0' } as never);
  const project = db.repos.projects.create({ slug: 'demo', name: 'Demo' });
  const account = db.repos.accounts.create({ provider: 'codex', name: 'codex-a', kind: 'subscription' });
  const run = db.repos.runs.create({
    project_id: project.id,
    mode: 'controller',
    node_id: node.id,
    provider: 'codex',
    model: 'gpt-6-luna',
    effort: 'low',
    account_id: account.id,
  } as never);
  const adapter = new CodexAdapter();
  const feed = (lines: string[]) =>
    app.transcripts!.ingest(
      node.id,
      run.id,
      lines.map((line) => ({ seq: ++seq, at: AT, line, events: adapter.parse(line) as never })),
    );
  /** What the node's rollout tail sends for one model call (`last_token_usage`, VM-1984). */
  const live = (usage: object) =>
    app.transcripts!.ingest(node.id, run.id, [
      { seq: ++seq, at: AT, line: '{}', events: [{ kind: 'usage_live', id: `c${seq}`, model: '', usage }] as never },
    ]);
  const usage = () => {
    const { input, cache_read, output } = db.repos.runs.get(run.id)!.usage;
    return { input, cache_read, output };
  };
  const window = () => {
    const { input, cache_read, output } = db.repos.accounts.get(account.id)!.usage_windows.five_hour;
    return { input, cache_read, output };
  };
  const context = () => sessionContextTokens(db.repos.runs.get(run.id)! as never);
  return { run, project, feed, live, usage, window, context };
}

/**
 * A Codex controller whose conversation grew by 5,000 new tokens with each of `messages` messages (one process each,
 * reporting the thread's total), then the owner's next message: does the session go on, and if not, why?
 */
async function nextMessageAfter(messages: number) {
  const s = setup();
  const node = db.repos.nodes.update(s.run.node_id!, { status: 'ready' } as never)!;
  const { runs } = app as unknown as { runs: RunService };
  db.repos.accounts.update(s.run.account_id!, { nodes: [node.id] } as never); // the Codex login on this node
  // The node's channel is up (no socket in this test).
  Object.assign((runs as unknown as { opts: object }).opts, { connectedNodes: () => [node] });
  const resumed: string[] = [];
  runs.setDispatcher({
    start: async () => undefined,
    stop: async () => true,
    input: async () => undefined,
    resume: async (r: { id: string }) => void resumed.push(r.id),
    nodeConnected: () => true,
  } as never);
  db.repos.runs.update(s.run.id, { status: 'running', session_ref: 'thread-1' } as never);
  for (let n = 1; n <= messages; n++) {
    const usage = { input_tokens: 24_500 * n, cached_input_tokens: 20_000 * n, output_tokens: 500 * n };
    s.feed([JSON.stringify({ type: 'turn.completed', usage })]);
  }
  db.repos.runs.update(s.run.id, { status: 'idle' } as never);
  const error = await runs.controllerSend(s.project as never, 'Next step?', 'owner').then(
    () => null,
    (err: unknown) => String(err),
  );
  const { status, reason } = db.repos.runs.get(s.run.id)!;
  return { goesOn: resumed.includes(s.run.id), status, reason, error };
}

it('control: the first turn of a thread counts as the provider reports it', () => {
  const s = setup();
  s.feed(first);
  // 29838 input tokens, 26368 of them cached, 41 output.
  expect(s.usage()).toEqual({ input: 3470, cache_read: 26368, output: 41 });
});

it('a resumed thread counts only the new turn, not all earlier turns again', () => {
  const s = setup();
  s.feed(first);
  s.feed(resumed); // the same thread id; usage 44811 input (41088 cached), 47 output for the whole thread
  expect(s.usage()).toEqual({ input: 3723, cache_read: 41088, output: 47 });
});

it("the resumed turn's live figures were right; its end adds the whole thread to the run and the account window", () => {
  const s = setup();
  s.feed(first);
  s.feed(resumed.slice(0, -1));
  // The resumed turn made one model call: 14973 input (14720 cached), 6 output.
  s.live({ input: 253, output: 6, cache_read: 14720, cache_write: 0, requests: 1 });
  const during = s.usage();
  expect(during).toEqual({ input: 3723, cache_read: 41088, output: 47 });
  s.feed(resumed.slice(-1));
  expect({ run: s.usage(), account: s.window() }).toEqual({ run: during, account: during });
});

it('the context size that ends a full controller session counts each turn once', () => {
  const s = setup();
  s.feed(first);
  expect(s.context()).toBe(3470 + 41);
  s.feed(resumed);
  expect(s.context()).toBe(3723 + 47); // new input + output of the thread
});

it('control: a Codex controller with a short conversation goes on with the next message', async () => {
  expect(await nextMessageAfter(2)).toEqual({ goesOn: true, status: 'starting', reason: null, error: null });
});

it('a Codex controller at 45,000 of 217,600 tokens goes on with the next message', async () => {
  expect(await nextMessageAfter(9)).toEqual({ goesOn: true, status: 'starting', reason: null, error: null });
});

const total = (input: number, output: number) =>
  JSON.stringify({
    type: 'turn.completed',
    usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output },
  });
const thread = (id: string) => JSON.stringify({ type: 'thread.started', thread_id: id });
const call = (input: number, output: number) => ({ input, output, cache_read: 0, cache_write: 0, requests: 1 });

it('a turn that ended without a total keeps its live figures; the next total does not add them again', () => {
  const s = setup();
  s.feed([thread('t1'), total(1000, 10)]);
  s.feed([thread('t1')]);
  s.live(call(2000, 20)); // then `turn.failed`: no usage
  s.feed([thread('t1')]);
  expect(s.usage()).toMatchObject({ input: 3000, output: 30 });
  s.live(call(3000, 30));
  s.feed([total(6000, 60)]);
  expect(s.usage()).toMatchObject({ input: 6000, output: 60 });
  expect(s.window()).toMatchObject({ input: 6000, output: 60 });
});

it('a first turn without a total, then another thread: the new thread counts from zero', () => {
  const s = setup();
  s.feed([thread('t1')]);
  s.live(call(2000, 20));
  s.feed([thread('t2'), total(500, 5)]);
  expect(s.usage()).toMatchObject({ input: 2500, output: 25 });
  s.feed([thread('t2'), total(900, 9)]);
  expect(s.usage()).toMatchObject({ input: 2900, output: 29 });
});

it('a total below the counted part adds nothing and is the base of the next one', () => {
  const s = setup();
  s.feed([thread('t1'), total(1000, 10)]);
  s.feed([thread('t1'), total(400, 4)]);
  expect(s.usage()).toMatchObject({ input: 1000, output: 10 });
  s.feed([thread('t1'), total(700, 7)]);
  expect(s.usage()).toMatchObject({ input: 1300, output: 13 });
});

it('a run counted before the upgrade (no remembered total) does not count its conversation again', () => {
  const s = setup();
  const usage = { input: 3000, output: 30, cache_read: 0, cache_write: 0, cost_usd: 0, requests: 2 };
  db.repos.runs.update(s.run.id, { session_ref: 't1', usage } as never); // totals 1000 and 2000 were added up
  s.feed([thread('t1'), total(2500, 25)]);
  expect(s.usage()).toMatchObject({ input: 3000, output: 30 });
  s.feed([thread('t1'), total(3000, 30)]);
  expect(s.usage()).toMatchObject({ input: 3500, output: 35 });
});
