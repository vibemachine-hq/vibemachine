// VM-2003 (bug hunt 2026-12-15 VM-1993, finding N1): the node's clone step tracker (CloneStepTracker.feed, runs.ts run output loop) looks at EVERY output line of
// the whole session and finds its marker anywhere in the line (parseCloneLine uses indexOf). A transcript line that only
// quotes a marker (a tool result showing a test file, the agent's final text) is dropped from the transcript and
// re-reported as a `workspace` step; a final `result` dropped this way never closes stdin, so the run hangs.
// Expected (clone-plan.ts / runs.ts comments, VM-951): only the clone step's own marker lines leave the transcript.
// Now a marker counts only at the start of a line or after a carriage return (cloneMarkerAt).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent, NodeRunExitMessage, NodeRunStatusMessage, NodeRunStepMessage } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter, CodexAdapter } from '@vibem/agent-adapters';
import { FakeRuntime } from '@vibem/shared/testing';
import { AccountLocks, NodeDataDir } from './data-dir.js';
import { RunExecutor, type RunChannel, type RunStart } from './runs.js';
import type { PreparedWorkspace } from './workspace.js';

const RUN = '01M8A0000000000000000000R1';
const PROJECT = '01M8A0000000000000000000P1';

let tmp: string;
let runtime: FakeRuntime;
let events: { line: string; events: readonly AgentEvent[] }[];
let reports: (NodeRunStatusMessage | NodeRunExitMessage)[];
let steps: NodeRunStepMessage[];
let executor: RunExecutor;

const channel: RunChannel = {
  requestSecrets: () => Promise.resolve({ VIBEM_TOKEN: 'vbm_run_token', CLAUDE_CODE_OAUTH_TOKEN: 'x' }), // secret-scan: allow (fake)
  runEvent: (_runId, line, evs) => {
    events.push({ line, events: evs });
    return Promise.resolve();
  },
  closeRun: () => Promise.resolve(),
  reportRun: (msg) =>
    msg.type === 'run.step' ? steps.push(msg) : msg.type === 'run.salvaged' ? undefined : reports.push(msg),
};

const claude = (): RunStart => ({
  id: RUN,
  project_id: PROJECT,
  project_slug: 'alpha',
  mode: 'dev',
  provider: 'claude',
  model: 'claude-haiku-5-5',
  effort: 'low',
  as_root: false,
  prompt: 'Look at the clone step tests.',
  resume_session: null,
  branch: `vibem/run-${RUN}`,
  max_run_minutes: 5,
  resources: { mem_limit_mb: 1024, cpus: 1, pids: 256 },
  network: { policy: 'full', allow: [] },
  account: null,
  repos: [],
});

const exitReport = () => reports.find((r): r is NodeRunExitMessage => r.type === 'run.exit');
const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

// Claude stream-json lines: the agent reads a test file of this very repo, then ends its turn.
const toolResult = (content: string) =>
  JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ tool_use_id: 't1', type: 'tool_result', content }] },
  });
const result = (t: string) =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: t, session_id: 'S' });
// What `cat packages/node/src/runs-clone.test.ts` shows (lines 344-347 of this tree).
const FILE_TEXT =
  "    runtime.script({\n      output: [\n        'vibem: clone: started 1 repo(s)',\n        'vibem: clone: ok 150',";

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-clone-quoted-'));
  const data = new NodeDataDir(join(tmp, 'data'), { homes: [join(tmp, 'home')] });
  await data.init();
  runtime = new FakeRuntime();
  events = [];
  reports = [];
  steps = [];
  executor = new RunExecutor({
    runtime,
    workspace: {
      prepare: (input) =>
        Promise.resolve<PreparedWorkspace>({
          sessionId: input.sessionId,
          dir: `/work/${input.sessionId}`,
          metaDir: `/meta/${input.sessionId}`,
          mounts: [{ source: `/host/work/${input.sessionId}`, target: `/work/${input.sessionId}`, readonly: false }],
          user: '1000:1000',
          repos: [],
          env: { GIT_CONFIG_GLOBAL: '/meta/gitconfig' },
        }),
    },
    dataDir: data,
    locks: new AccountLocks(data.path('locks')),
    adapters: { claude: new ClaudeCodeAdapter(), codex: new CodexAdapter() },
    image: 'vibemachine-run:dev',
    masterUrl: 'http://master:3100',
    nodeId: 'NODE1',
    accountWaitMs: 200,
    stopGraceMs: 10,
  });
  executor.attach(channel);
});

afterEach(async () => {
  if (!exitReport()) await executor.stop(RUN, 'test over').catch(() => undefined);
  await until(() => exitReport() !== undefined).catch(() => undefined);
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('clone markers quoted in the transcript (VM-2003)', () => {
  it('control (passes): the same lines without a marker reach the transcript and the run ends', async () => {
    runtime.script({ hang: true, output: [toolResult('plain file text'), result('Done.')], echo: () => [] });
    await executor.start(claude());
    await until(() => exitReport() !== undefined);
    expect(events.some((e) => e.line.includes('"tool_result"'))).toBe(true);
    expect(exitReport()).toMatchObject({ outcome: 'succeeded' });
  });

  it('a tool result that shows a file with clone markers stays in the transcript (no extra workspace step)', async () => {
    runtime.script({ output: [toolResult(FILE_TEXT), result('read it')], exitCode: 0 });
    await executor.start(claude());
    await until(() => exitReport() !== undefined);
    // The agent's tool result must reach the master's transcript like any other line.
    expect(events.some((e) => e.line.includes('"tool_result"'))).toBe(true);
    // And no clone step was reported mid-session: the docker runtime here runs no clone step at all.
    expect(steps.filter((s) => s.step === 'workspace').map((s) => `${s.state}:${s.detail}`)).not.toContain(
      'started:cloning 1 repo(s) in the container',
    );
  });

  it('a final result whose text quotes a clone marker ends the turn: stdin closes and the run ends', async () => {
    runtime.script({
      hang: true,
      output: [result('Done: the clone step now prints `vibem: clone: ok 1500` when it finished.')],
      // A stream-json CLI: exits when its stdin closes.
      echo: () => [],
    });
    await executor.start(claude());
    await until(() => runtime.started.length === 1);
    let ended = true;
    await until(() => exitReport() !== undefined).catch(() => (ended = false));
    expect(events.some((e) => e.events.some((x) => x.kind === 'result'))).toBe(true);
    expect([...runtime.input.values()].at(-1)?.closed).toBe(true);
    expect(ended).toBe(true);
  });
});
