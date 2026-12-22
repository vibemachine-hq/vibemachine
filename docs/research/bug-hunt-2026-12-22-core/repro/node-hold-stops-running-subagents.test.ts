/* eslint-disable @typescript-eslint/no-unused-vars, prefer-const -- the setup is copied whole from runs.test.ts */
// VM-2222: a session that ended its turn while its background subagents still work is stopped after the hold time as
// soon as ONE background command of the session itself is open too. The subagents die with it and
// their work is lost. Expected: background subagents keep the session alive until they report (packages/node/src/runs.ts,
// comment of VM-1501 in the hold timer; the sibling timer after the final result, `stopLeftover`, does wait).
// The setup is copied from packages/node/src/runs.test.ts ("waiting sessions").
// Node run sessions (task 268): workspace → account lease → session env → container → transcript → exit report.
import { RunPeaks } from '../../../../packages/node/src/run-peaks.js';
import { execFileSync } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCodeAdapter, CodexAdapter } from '../../../../packages/agent-adapters/src/index.js';
import {
  OOM_CHILD_NOTE,
  type AgentEvent,
  type NodeRunExitMessage,
  type NodeRunStatusMessage,
  type NodeRunStepMessage,
} from '../../../../packages/shared/src/index.js';
import { FakeRuntime } from '../../../../packages/shared/src/testing/index.js';
import type { Runtime, RuntimeExit, RuntimeHandle, RuntimeInstance } from '../../../../packages/shared/src/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountLocks, NodeDataDir } from '../../../../packages/node/src/data-dir.js';
import {
  autoCommitArgv,
  commandRuns,
  imageCliVersion,
  OutputTail,
  keepOnLimit,
  outcomeOf,
  stderrForReason,
  plainMasterUrl,
  readProxyPath,
  readProxyUrl,
  RUN_GIT_STATUS_CACHE_MS,
  RUN_MASTER_CA_PATH,
  RUN_STDIN_DIR,
  RunExecutor,
  runDockerSocketPath,
  type RunChannel,
  type RunExecutorOptions,
  type RunImageSource,
  resolveRunImage,
  type RunStart,
  workerEnv,
} from '../../../../packages/node/src/runs.js';
import { ImageBuildError, type EnsuredImage, type EnsureImageInput } from '../../../../packages/node/src/images.js';
import type { RunControl } from '../../../../packages/node/src/docker/run-control.js';
import { registryAuthHeader } from '../../../../packages/node/src/docker/deploy-proxy.js';
import { WorkspaceManager, type PrepareInput, type PreparedWorkspace } from '../../../../packages/node/src/workspace.js';

const RUN = '01M8A0000000000000000000R1';
const PROJECT = '01M8A0000000000000000000P1';
const codexFixture = (name: string) =>
  readFileSync(
    join(import.meta.dirname, '..', '..', 'agent-adapters', 'test', 'fixtures', 'codex', `${name}.jsonl`),
    'utf8',
  )
    .split('\n')
    .filter(Boolean);

let tmp: string;
let data: NodeDataDir;
let locks: AccountLocks;
let runtime: FakeRuntime;
let prepared: PrepareInput[];
let events: { line: string; events: readonly AgentEvent[] }[];
let reports: (NodeRunStatusMessage | NodeRunExitMessage)[];
let steps: NodeRunStepMessage[];
let closed: string[];
let secretsAsked: string[];
let executor: RunExecutor;
/** Added to every session env (a test sets and clears it). */
let extraSecrets: Record<string, string> = {};

const channel: RunChannel = {
  requestSecrets: (runId) => {
    secretsAsked.push(runId);
    return Promise.resolve({
      VIBEM_TOKEN: 'vbm_run_token',
      CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-x',
      ...extraSecrets,
    });
  },
  runEvent: (_runId, line, evs) => {
    events.push({ line, events: evs });
    return Promise.resolve();
  },
  closeRun: (runId) => {
    closed.push(runId);
    return Promise.resolve();
  },
  reportRun: (msg) =>
    msg.type === 'run.step' ? steps.push(msg) : msg.type === 'run.salvaged' ? undefined : reports.push(msg),
};

function run(extra: Partial<RunStart> = {}): RunStart {
  return {
    id: RUN,
    project_id: PROJECT,
    project_slug: 'alpha',
    mode: 'dev',
    provider: 'codex',
    model: 'gpt-6-luna',
    effort: 'low',
    as_root: false,
    prompt: 'Run cat note.txt and reply with the secret word.',
    resume_session: null,
    branch: `vibem/run-${RUN}`,
    max_run_minutes: 5,
    resources: { mem_limit_mb: 1024, cpus: 1, pids: 256 },
    network: { policy: 'full', allow: [] },
    account: null,
    repos: [],
    ...extra,
  };
}

const exitReport = () => reports.find((r): r is NodeRunExitMessage => r.type === 'run.exit');
const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-runs-'));
  data = new NodeDataDir(join(tmp, 'data'), { homes: [join(tmp, 'home')] });
  await data.init();
  locks = new AccountLocks(data.path('locks'));
  runtime = new FakeRuntime();
  prepared = [];
  events = [];
  reports = [];
  steps = [];
  wsWarnings = undefined;
  wsFetched = undefined;
  closed = [];
  secretsAsked = [];
  executor = new RunExecutor(executorOptions());
  executor.attach(channel);
});

/** The executor of the tests above (`extra` overrides options, e.g. shorter timers). */
function executorOptions(extra: Partial<RunExecutorOptions> = {}): RunExecutorOptions {
  return {
    runtime,
    workspace: {
      prepare: (input) => {
        prepared.push(input);
        const ws: PreparedWorkspace = {
          sessionId: input.sessionId,
          dir: `/work/${input.sessionId}`,
          metaDir: `/meta/${input.sessionId}`,
          mounts: [{ source: `/host/work/${input.sessionId}`, target: `/work/${input.sessionId}`, readonly: false }],
          user: '1000:1000',
          repos: [],
          env: { GIT_CONFIG_GLOBAL: '/meta/gitconfig' },
          ...(wsWarnings ? { warnings: wsWarnings } : {}),
          ...(wsFetched ? { fetched: wsFetched } : {}),
        };
        return Promise.resolve(ws);
      },
    },
    dataDir: data,
    locks,
    adapters: { claude: new ClaudeCodeAdapter(), codex: new CodexAdapter() },
    image: 'vibemachine-run:dev',
    masterUrl: 'http://master:3100',
    nodeId: 'NODE1',
    accountWaitMs: 200,
    stopGraceMs: 10,
    ...extra,
  };
}
afterEach(async () => {
  // A stopped run may still be creating its cache dirs (task VM-89): retry ENOTEMPTY instead of failing.
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/** Notes the fake workspace reports (task VM-69). */
let wsWarnings: string[] | undefined;
let wsFetched: PreparedWorkspace['fetched'];

describe('waiting for subagents while another background job is open', () => {
    const tool = (name: string, input: object) =>
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name, input }] } });
    const text = (t: string) =>
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } });
    const result = (t: string) =>
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: t, session_id: 'S' });
    const wake = tool('ScheduleWakeup', { delaySeconds: 1500, prompt: 'check the gate', reason: 'gate running' });
    const inputOf = () => [...runtime.input.values()].at(-1)!;
    // VM-338: the hold follows the background job's real state, not the fact that one was started.
    const bgCall = (id: string, command: string) =>
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command, run_in_background: true } }] },
      });
    const bgRunning = (id: string, taskId: string) =>
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              tool_use_id: id,
              type: 'tool_result',
              content: `Command running in background with ID: ${taskId}. Output is being written to: /tmp/${taskId}.output. You will be notified when it completes.`,
            },
          ],
        },
      });
    const bgDone = (id: string, taskId: string) =>
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n<summary>Background command completed (exit code 0)</summary>\n</task-notification>`,
            },
          ],
        },
      });
    const holdSteps = () => steps.filter((s) => s.step === 'session' && s.state === 'info').map((s) => s.detail);
    const claude = (extra: Partial<RunStart> = {}) => run({ provider: 'claude', model: 'claude-haiku-5-5', ...extra });

    const agentCall = (id: string) =>
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id, name: 'Agent', input: { description: 'inventory', prompt: 'list x' } }],
        },
      });
    const taskStarted = (id: string, taskId: string) =>
      JSON.stringify({
        type: 'system',
        subtype: 'task_started',
        task_id: taskId,
        tool_use_id: id,
        description: 'inventory',
        subagent_type: 'general-purpose',
        is_backgrounded: true,
        task_type: 'local_agent',
      });
    const taskDone = (id: string, taskId: string) =>
      JSON.stringify({
        type: 'system',
        subtype: 'task_notification',
        task_id: taskId,
        tool_use_id: id,
        status: 'completed',
        output_file: '',
        summary: 'inventory done',
      });


    /** A Bash call in the background, made by the subagent `parent` or (null) by the session itself. */
    const bash = (id: string, command: string, parent: string | null) =>
      JSON.stringify({
        type: 'assistant',
        parent_tool_use_id: parent,
        message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command, run_in_background: true } }] },
      });
    const waiting = async (extra: string[]) => {
      executor = new RunExecutor(
        executorOptions({ backgroundHoldMs: 100, leftoverGraceMs: 150, leftoverNoticeMs: 20 }),
      );
      executor.attach(channel);
      runtime.script({
        hang: true,
        liveAfterEof: true,
        output: [agentCall('ag1'), taskStarted('ag1', 'a1'), ...extra, result('waiting for the reviewer')],
        echo: () => [],
      });
      await executor.start(claude());
      await until(() => holdSteps().some((s) => /still running: holding|stopping the session/.test(s ?? '')));
    };

    it('control: only a subagent is open, the session is held until it reports', async () => {
      await waiting([]);
      expect(holdSteps().filter((s) => /stopping the session/.test(s ?? ''))).toEqual([]);
      expect(inputOf().closed).toBe(false);
    });

    it('control: a background command of the subagent itself does not end the hold', async () => {
      await waiting([bash('b1', 'pnpm test --watch', 'ag1')]);
      expect(holdSteps().filter((s) => /stopping the session/.test(s ?? ''))).toEqual([]);
      expect(inputOf().closed).toBe(false);
    });

    it('the session itself left a background command: the session is still held for the subagent', async () => {
      await waiting([bash('b1', 'pnpm dev', null)]);
      expect(holdSteps().filter((s) => /stopping the session/.test(s ?? ''))).toEqual([]);
      expect(inputOf().closed).toBe(false);
    });
});
