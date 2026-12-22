// VM-2222: `codex exec resume` reports `turn.completed.usage` for the whole thread, not for the turn. The adapter and
// the master add it as one more turn's usage, so every resumed Codex process counts all earlier turns again (run usage,
// usage buckets, account windows). The two recorded real fixtures (one thread: first turn, then its resume) show it.
// Expected: the run's usage equals what the thread spent (DECISIONS "Usage per turn", SPEC §17.8, VM-1984).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { CodexAdapter } from '../../../../packages/agent-adapters/src/index.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

// pino is a dependency of the master package, not of the repo root.
const { pino } = createRequire(new URL('../../../../packages/master/package.json', import.meta.url))('pino');
const AT = '2026-12-22T09:59:00.000Z';
const recorded = (name: string) =>
  readFileSync(
    join(import.meta.dirname, '../../../../packages/agent-adapters/test/fixtures/codex', `${name}.jsonl`),
    'utf8',
  )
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
  return { feed, live, usage, window };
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
