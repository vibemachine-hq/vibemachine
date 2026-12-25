// A Docker session the node restarts inside its run (queued steers VM-527, interrupted mid tool use VM-1774) behind the
// stdin relay (VM-1673): the restart gets a fresh io dir, so the new process reads its first message from an open input
// instead of finding the first process's end marker (VM-2251).
// The "container" is a local process with DockerRuntime's own command and input (relayArgv, withRelayInput); the first
// test checks that the real container body of the restart mounts the same dir.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { ClaudeCodeAdapter, CodexAdapter } from '@vibem/agent-adapters';
import type {
  NodeRunExitMessage,
  NodeRunStepMessage,
  Runtime,
  RuntimeExit,
  RuntimeHandle,
  RuntimeSpec,
} from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountLocks, NodeDataDir } from './data-dir.js';
import { DockerRuntime, withRelayInput } from './docker/runtime.js';
import { RUN_STDIN_DIR, RunExecutor, type RunChannel, type RunExecutorOptions, type RunStart } from './runs.js';
import { STDIN_EOF, prepareStdinDir, relayArgv } from './stdin-relay.js';
import type { PreparedWorkspace } from './workspace.js';

const RUN = '01M8A0000000000000000000R1';

const until = async (cond: () => boolean, ms: number, what: string) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

const run = (): RunStart => ({
  id: RUN,
  project_id: '01M8A0000000000000000000P1',
  project_slug: 'alpha',
  mode: 'dev',
  provider: 'claude',
  model: 'claude-haiku-5-5',
  effort: 'low',
  as_root: false,
  prompt: 'Do the task.',
  resume_session: null,
  branch: `vibem/run-${RUN}`,
  max_run_minutes: 5,
  resources: { mem_limit_mb: 1024, cpus: 1, pids: 256 },
  network: { policy: 'full', allow: [] },
  account: null,
  repos: [],
});

function recorder() {
  const lines: string[] = [];
  /** Per session event: whether the node marked it as a new CLI process (VM-2329). */
  const newProcess: boolean[] = [];
  const steps: NodeRunStepMessage[] = [];
  const exits: NodeRunExitMessage[] = [];
  const channel: RunChannel = {
    requestSecrets: () => Promise.resolve({}),
    runEvent: (_id, line, events) => {
      lines.push(line);
      for (const e of events) if (e.kind === 'session') newProcess.push(e.newProcess === true);
      return Promise.resolve();
    },
    closeRun: () => Promise.resolve(),
    reportRun: (msg) => {
      if (msg.type === 'run.step') steps.push(msg);
      else if (msg.type === 'run.exit') exits.push(msg);
    },
  };
  return { channel, lines, newProcess, steps, exits };
}

let tmp: string;
let data: NodeDataDir;
beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-resume-relay-'));
  data = new NodeDataDir(join(tmp, 'data'), { homes: [join(tmp, 'home')] });
  await data.init();
});
afterEach(() => rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const executor = (runtime: Runtime, stdinRelay: boolean) =>
  new RunExecutor({
    runtime,
    workspace: {
      prepare: (input) =>
        Promise.resolve({
          sessionId: input.sessionId,
          dir: join(tmp, 'sessions', input.sessionId, 'ws'),
          metaDir: join(tmp, 'sessions', input.sessionId, 'meta'),
          mounts: [],
          user: '1000:1000',
          env: {},
          repos: [],
        } as unknown as PreparedWorkspace),
      commits: () => Promise.resolve([]),
      push: () => Promise.resolve(),
      release: () => Promise.resolve(),
      reapSessions: () => Promise.resolve([]),
    } as RunExecutorOptions['workspace'],
    dataDir: data,
    locks: new AccountLocks(data.path('locks')),
    adapters: { claude: new ClaudeCodeAdapter(), codex: new CodexAdapter() },
    image: 'img',
    masterUrl: 'http://master.example.com:3100',
    nodeId: 'NODE1',
    runStateDir: join(tmp, 'run-state'),
    stopGraceMs: 10,
    stdinRelay,
  });

// Claude stream-json lines.
const init = () => JSON.stringify({ type: 'system', subtype: 'init', session_id: 'S1' });
const text = (t: string) =>
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t }] } });
const result = (t: string) =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: t, session_id: 'S1' });

/**
 * What DockerRuntime.startCreated does with a spec, the "container" being a local process: with a stdin relay the
 * command runs behind relayArgv and the node writes through withRelayInput, else over a plain stdin pipe.
 */
class LocalDocker implements Runtime {
  readonly name = 'docker';
  readonly capabilities = {
    isolation: 'container' as const,
    resourceLimits: true,
    networkPolicy: true,
    gpu: false,
    inspect: true,
  };
  readonly started: RuntimeSpec[] = [];
  /** Whether the io dir held the end marker when each process started. */
  readonly endedBefore: boolean[] = [];
  /** The stand-in CLI of each start: a shell script. */
  constructor(private readonly clis: string[]) {}
  start(spec: RuntimeSpec): Promise<RuntimeHandle> {
    this.started.push(spec);
    this.endedBefore.push(!!spec.stdinRelay && existsSync(join(spec.stdinRelay.dir, STDIN_EOF)));
    const cli = ['/bin/sh', '-c', this.clis[this.started.length - 1]!];
    const relay = spec.stdinRelay;
    const [cmd, ...args] = relay ? relayArgv(relay.dir, cli) : cli;
    const child = spawn(cmd!, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    // Kept until somebody reads: readline drops lines nobody iterates over yet, and Node the rest at the child's exit.
    const out = child.stdout.pipe(new PassThrough());
    const exit = new Promise<RuntimeExit>((r) =>
      child.on('close', (code) => r({ exitCode: code ?? 137, killed: code === null })),
    );
    const handle: RuntimeHandle = {
      id: `c${this.started.length}`,
      output: () => createInterface({ input: out }),
      wait: () => exit,
      stop: () => {
        child.kill('SIGKILL');
        return exit;
      },
      exec: () => Promise.resolve(''),
    };
    if (relay) {
      child.stdin.end();
      return Promise.resolve(withRelayInput(handle, relay.dir, spec));
    }
    child.stdin.on('error', () => undefined);
    if (spec.stdin) child.stdin.write(spec.stdin);
    return Promise.resolve({
      ...handle,
      write: (d: string) => child.stdin.write(d) !== undefined,
      endInput: () => child.stdin.end(),
    });
  }
  list = () => Promise.resolve([]);
}

const print = (...lines: string[]) => lines.map((l) => `printf '%s\\n' '${l}'`).join('\n');

/** First process: takes the prompt, ends its turn, keeps working after EOF until `go` exists. Second: saves its stdin. */
async function steeredAfterInputClosed(stdinRelay: boolean) {
  const go = join(tmp, 'go');
  const got = join(tmp, 'second-stdin');
  const rt = new LocalDocker([
    [
      'read -r prompt',
      print(init(), result('e2e started')),
      'cat >/dev/null', // stdin closes at the result
      print(text('input closed, still working')),
      `while [ ! -e '${go}' ]; do sleep 0.02; done`,
    ].join('\n'),
    // Claude `--resume` in stream-json input mode: one line in, one turn out; EOF without a line = nothing to do.
    [
      `if read -r line; then printf '%s\\n' "$line" >'${got}'`,
      print(init(), result('did it')),
      `else : >'${got}'; fi`,
      'exit 0',
    ].join('\n'),
  ]);
  const ex = executor(rt, stdinRelay);
  const rec = recorder();
  ex.attach(rec.channel);
  await ex.start(run());
  await until(() => rec.lines.some((l) => l.includes('still working')), 10_000, 'input of the first process closed');
  expect(await ex.steer(RUN, 'do VM-515 then end', 'owner')).toEqual({ delivered: false, queued: true });
  writeFileSync(go, '');
  await until(() => rec.exits.length === 1, 10_000, 'run.exit');
  return { rt, rec, stdin: existsSync(got) ? readFileSync(got, 'utf8') : null };
}

/** First process: takes the prompt, ends its turn (stdin closes), then its next turn ends mid tool use (exit 1). */
async function interruptedAfterInputClosed(stdinRelay: boolean) {
  const got = join(tmp, 'second-stdin');
  const cut = JSON.stringify({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    stop_reason: 'tool_use',
    session_id: 'S1',
    errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use'],
  });
  const rt = new LocalDocker([
    [
      'read -r prompt',
      print(init(), result('started')),
      'cat >/dev/null',
      print(init(), text('a job ended'), cut),
      'exit 1',
    ].join('\n'),
    [
      `if read -r line; then printf '%s\\n' "$line" >'${got}'`,
      print(init(), result('done')),
      `else : >'${got}'; fi`,
      'exit 0',
    ].join('\n'),
  ]);
  const ex = executor(rt, stdinRelay);
  const rec = recorder();
  ex.attach(rec.channel);
  await ex.start(run());
  await until(() => rec.exits.length === 1, 10_000, 'run.exit');
  return { rt, rec, stdin: existsSync(got) ? readFileSync(got, 'utf8') : null };
}

describe('VM-2251 a session resumed inside its run with the stdin relay', () => {
  it('production: the restarted container mounts the same io dir and reads its input through the relay', async () => {
    const { rt } = await steeredAfterInputClosed(true);
    const bodies = rt.started.map(
      (spec) =>
        new DockerRuntime().createBody(spec) as {
          Cmd: string[];
          HostConfig: { Mounts: { Source: string; Target: string; ReadOnly: boolean }[] };
        },
    );
    const io = bodies.map((b) => b.HostConfig.Mounts.find((m) => m.Target === RUN_STDIN_DIR));
    expect(io[0]).toMatchObject({ Source: rt.started[0]!.stdinRelay!.dir, ReadOnly: false });
    expect(io[1]).toEqual(io[0]);
    for (const b of bodies) expect(b.Cmd.slice(0, 5)).toEqual(relayArgv(RUN_STDIN_DIR, []));
  });

  it('control: without the relay the resumed session reads the queued steer', async () => {
    const { rt, stdin, rec } = await steeredAfterInputClosed(false);
    expect(rt.started).toHaveLength(2);
    expect(rt.started[1]!.stdinRelay).toBeUndefined();
    expect(stdin).toContain('do VM-515 then end');
    expect(rec.exits[0]).toMatchObject({ outcome: 'succeeded' });
  });

  it('with the relay (default for Docker on Linux) the resumed session reads the queued steer', async () => {
    const { rt, stdin, rec } = await steeredAfterInputClosed(true);
    expect(rt.started).toHaveLength(2);
    expect(rt.started[1]!.stdinRelay).toBeDefined();
    // The node said it delivers it …
    expect(rec.steps.some((s) => /resuming the session for 1 steer message/.test(s.detail ?? ''))).toBe(true);
    // … so the CLI must read it, not find an input that is over.
    expect({ stdin, endedBefore: rt.endedBefore, outcome: rec.exits[0]!.outcome }).toEqual({
      stdin: expect.stringContaining('do VM-515 then end'),
      endedBefore: [false, false],
      outcome: 'succeeded',
    });
  });

  it('control: without the relay an interrupted session reads the note it is resumed with', async () => {
    const { stdin, rec } = await interruptedAfterInputClosed(false);
    expect(stdin).toContain('interrupted in the middle of a tool call');
    // Two turns of the first process, then the resumed one: only the first session line of each is a new process.
    expect(rec.newProcess).toEqual([true, false, true]);
    expect(rec.exits[0]).toMatchObject({ outcome: 'succeeded' });
  });

  it('with the relay an interrupted session whose input had closed reads the note it is resumed with', async () => {
    const { stdin, rec } = await interruptedAfterInputClosed(true);
    expect({ stdin, outcome: rec.exits[0]!.outcome, reason: rec.exits[0]!.reason }).toEqual({
      stdin: expect.stringContaining('interrupted in the middle of a tool call'),
      outcome: 'succeeded',
      reason: 'agent finished',
    });
  });

  it('a first message the relay does not take is an error, not an empty input', async () => {
    const io = join(tmp, 'io');
    await prepareStdinDir(io, { noInput: true });
    const handle = { id: 'c1', wait: () => new Promise(() => undefined) } as unknown as RuntimeHandle;
    expect(() => withRelayInput(handle, io, { stdin: 'hello\n', stdinOpen: true })).toThrow(/not delivered/);
    // Adopting a session whose input is over writes nothing: a handle without `write`.
    expect(withRelayInput(handle, io, { stdinOpen: true }).write).toBeUndefined();
  });
});
