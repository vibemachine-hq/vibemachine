// VM-2329 (found by bug hunt VM-2222): a background subagent works on after the turn that started it got its result. Its
// calls are counted live (`usage_live`, VM-938); the next turn's `system init` line made them final, and that turn's
// result reported them again (`model_usage_since_last_result` covers everything since the last result, subagents
// included), so they counted twice in the run, the usage series, the budgets and the account windows.
import type { Project, Run } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '@vibem/agent-adapters';
import type { MasterDatabase } from '../db/index.js';
import { MemoryTranscriptStore, TranscriptService } from '../transcripts/index.js';
import { UsageService } from './service.js';
import { memoryDb } from '../../test/db.js';

const MODEL = 'claude-opus-5-6'; // $20 per MTok output
const SID = '7d3c2c4e-0f55-4a4e-9a8e-2c9c1d6c0a11';
let mdb: MasterDatabase;
let project: Project;
let nodeId: string;
const t0 = Date.parse('2026-12-22T10:00:00Z');

beforeEach(() => {
  mdb = memoryDb();
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
  nodeId = mdb.repos.nodes.create({ name: 'pi', arch: 'arm64' } as never).id;
});
afterEach(() => mdb.close());

/** Claude Code prints `system init` at the start of every turn of a stream-json session. */
const init = () => ({ type: 'system', subtype: 'init', session_id: SID, model: MODEL });
const call = (id: string, output: number, parent: string | null = null) => ({
  type: 'assistant',
  message: {
    id,
    model: MODEL,
    role: 'assistant',
    content: [{ type: 'text', text: 'working' }],
    usage: { input_tokens: 0, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  },
  parent_tool_use_id: parent,
  session_id: SID,
});
const usage = (output: number) => ({
  [MODEL]: {
    inputTokens: 0,
    outputTokens: output,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    costUSD: (output * 20) / 1e6,
  },
});
const result = (sinceLast: number, total: number) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  num_turns: 1,
  result: 'ok',
  session_id: SID,
  modelUsage: usage(total),
  model_usage_since_last_result: usage(sinceLast),
});

/** `starts`: the lines that begin a CLI process; the node marks their session event. */
function play(lines: object[], starts: number[] = [0]) {
  const run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    node_id: nodeId,
    provider: 'claude',
    model: MODEL,
    effort: 'low',
    status: 'running',
  } as never) as Run;
  const adapter = new ClaudeCodeAdapter();
  const svc = new TranscriptService({
    repos: mdb.repos,
    store: new MemoryTranscriptStore(),
    usage: new UsageService({ repos: mdb.repos, now: () => t0 + 3_600_000 }),
  });
  lines.forEach((l, i) => {
    const line = JSON.stringify(l);
    const at = new Date(t0 + i * 60_000).toISOString();
    const events = adapter
      .parse(line)
      .map((e) => (e.kind === 'session' && starts.includes(i) ? { ...e, newProcess: true } : e));
    svc.ingest(nodeId, run.id, [{ seq: i + 1, at, line, events: events as never }]);
  });
  const series = mdb.repos.usage
    .series({ since: new Date(t0 - 60_000).toISOString(), until: new Date(t0 + 86_400_000).toISOString(), by: 'day' })
    .reduce((s, p) => s + p.output, 0);
  const u = (mdb.repos.runs.get(run.id) as Run).usage;
  return { output: u.output, cost: u.cost_usd, series };
}

const started = {
  type: 'system',
  subtype: 'task_started',
  task_id: 'a1',
  tool_use_id: 'toolu_A',
  is_backgrounded: true,
  task_type: 'local_agent',
};
const done = {
  type: 'system',
  subtype: 'task_notification',
  task_id: 'a1',
  tool_use_id: 'toolu_A',
  status: 'completed',
  summary: 'done',
};

it('control: a subagent that ends within its turn counts once', () => {
  const lines = [init(), call('m1', 10_000), call('s1', 500_000, 'toolu_A'), result(510_000, 510_000)];
  expect(play(lines)).toEqual({ output: 510_000, cost: 10.2, series: 510_000 });
});

it('a background subagent that works on after the result of its turn counts once', () => {
  const lines = [
    init(),
    call('m1', 10_000),
    started,
    result(10_000, 10_000), // the main agent waits for the report
    call('s1', 200_000, 'toolu_A'),
    call('s2', 300_000, 'toolu_A'),
    done,
    init(), // the notification starts the next turn
    call('m2', 20_000),
    result(520_000, 530_000), // since the last result: the subagent and this turn
  ];
  expect(play(lines)).toEqual({ output: 530_000, cost: 10.6, series: 530_000 });
});

it('what a killed process spent without a result stays when a new process resumes the session', () => {
  const lines = [
    init(),
    call('m1', 10_000),
    call('s1', 200_000, 'toolu_A'), // killed here
    init(),
    call('m2', 20_000),
    result(20_000, 20_000),
  ];
  expect(play(lines, [0, 3])).toEqual({ output: 230_000, cost: 4.6, series: 230_000 });
});
