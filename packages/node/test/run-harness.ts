// Shared helpers for tests of node runs (from the bug hunt VM-2222): an executor with a recording channel, Docker-like
// containers that outlive the node process and a fake systemd.
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AgentEvent,
  NodeRunExitMessage,
  NodeRunStatusMessage,
  NodeRunStepMessage,
  Runtime,
  RuntimeExit,
  RuntimeHandle,
  RuntimeInstance,
} from '@vibem/shared';
import { ClaudeCodeAdapter, CodexAdapter } from '@vibem/agent-adapters';
import { AccountLocks, NodeDataDir } from '../src/data-dir.js';
import { RunExecutor, type RunChannel, type RunExecutorOptions, type RunStart } from '../src/runs.js';
import { HOST_SCRIPT, type HostCommands } from '../src/host/runtime.js';
import type { PreparedWorkspace } from '../src/workspace.js';

export const RUN = '01M8A0000000000000000000R1';
export const PROJECT = '01M8A0000000000000000000P1';
export const branch = `vibem/run-${RUN}`;

export const until = async (cond: () => boolean, ms = 5000, what = 'condition') => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
/** True when `cond` held within `ms` (for "it never happens" assertions that fail by assertion, not by timeout). */
export const within = async (cond: () => boolean, ms: number) =>
  until(cond, ms).then(
    () => true,
    () => false,
  );

export function run(extra: Partial<RunStart> = {}): RunStart {
  return {
    id: RUN,
    project_id: PROJECT,
    project_slug: 'alpha',
    mode: 'dev',
    provider: 'claude',
    model: 'claude-haiku-5-5',
    effort: 'low',
    as_root: false,
    prompt: 'Do the task.',
    resume_session: null,
    branch,
    max_run_minutes: 5,
    resources: { mem_limit_mb: 1024, cpus: 1, pids: 256 },
    network: { policy: 'full', allow: [] },
    account: null,
    repos: [],
    ...extra,
  };
}

export const repo = {
  name: 'workspace',
  role: 'workspace' as const,
  remote: 'http://git.example.com/ws.git',
  path: '.',
  default_branch: 'main',
  merge_to: 'main',
  readonly: false,
  push_allow: [],
  push_deny: [],
};

export const freshCreds = {
  VIBEM_TOKEN: 'vbm_run_token', // secret-scan: allow (fake)
  VIBEM_GIT_USER: 'u',
  VIBEM_GIT_TOKEN: 'read', // secret-scan: allow (fake)
  VIBEM_GIT_PUSH_TOKEN: 'push', // secret-scan: allow (fake)
  VIBEM_GIT_ORIGIN: 'http://git.example.com',
};
/** What the master hands for a salvage: git access only. */
export const salvageCreds = (({ VIBEM_TOKEN: _t, ...rest }) => rest)(freshCreds);

/** A channel that records everything (one per "node process"). */
export function recorder(extra: Partial<RunChannel> = {}) {
  const lines: string[] = [];
  const events: AgentEvent[] = [];
  const steps: NodeRunStepMessage[] = [];
  const exits: NodeRunExitMessage[] = [];
  const statuses: NodeRunStatusMessage[] = [];
  const salvaged: unknown[] = [];
  const asked: { id: string; adopt: boolean }[] = [];
  const channel: RunChannel = {
    requestSecrets: (id, opts) => {
      asked.push({ id, adopt: opts?.adopt === true });
      return Promise.resolve({ ...freshCreds });
    },
    runEvent: (_id, line, evs) => {
      lines.push(line);
      events.push(...evs);
      return Promise.resolve();
    },
    closeRun: () => Promise.resolve(),
    reportRun: (msg) => {
      if (msg.type === 'run.step') steps.push(msg);
      else if (msg.type === 'run.salvaged') salvaged.push(msg);
      else if (msg.type === 'run.exit') exits.push(msg);
      else statuses.push(msg);
    },
    ...extra,
  };
  return { channel, lines, events, steps, exits, statuses, salvaged, asked };
}

export interface World {
  tmp: string;
  data: NodeDataDir;
  locks: AccountLocks;
  /** Workspace calls in order: `push workspace <branch>`, `release <id>`, … */
  order: string[];
  stateFile(id?: string): string;
  adoptState(id?: string): Record<string, unknown> | undefined;
  executor(rt: Runtime, extra?: Partial<RunExecutorOptions>): RunExecutor;
  close(): Promise<void>;
}

export async function world(): Promise<World> {
  const tmp = await mkdtemp(join(tmpdir(), 'vibem-hunt-node-'));
  const data = new NodeDataDir(join(tmp, 'data'), { homes: [join(tmp, 'home')] });
  await data.init();
  const locks = new AccountLocks(data.path('locks'));
  const order: string[] = [];
  const stateFile = (id = RUN) => join(tmp, 'run-state', `${id}.json`);
  return {
    tmp,
    data,
    locks,
    order,
    stateFile,
    adoptState: (id = RUN) => {
      try {
        return (JSON.parse(readFileSync(stateFile(id), 'utf8')) as { adopt?: Record<string, unknown> }).adopt;
      } catch {
        return undefined;
      }
    },
    executor: (rt, extra = {}) =>
      new RunExecutor({
        runtime: rt,
        workspace: {
          prepare: (input) =>
            Promise.resolve({
              sessionId: input.sessionId,
              dir: join(tmp, 'sessions', input.sessionId, 'ws'),
              metaDir: join(tmp, 'sessions', input.sessionId, 'meta'),
              mounts: [],
              user: '1000:1000',
              env: { GIT_CONFIG_GLOBAL: '/m/gitconfig' },
              repos: input.repos?.length
                ? [
                    {
                      name: 'workspace',
                      role: 'workspace',
                      dir: join(tmp, 'sessions', input.sessionId, 'ws'),
                      branch,
                      base: 'b0',
                      readonly: false,
                      pushAllowed: false,
                    },
                  ]
                : [],
            } as unknown as PreparedWorkspace),
          commits: (_slug, _id, r) => {
            order.push(`commits ${r.name}`);
            return Promise.resolve([{ sha: 'c1', message: 'feat: half done' }]);
          },
          push: (_slug, _id, r, b) => {
            order.push(`push ${r.name} ${b}`);
            return Promise.resolve();
          },
          release: (_slug, id) => {
            order.push(`release ${id}`);
            return Promise.resolve();
          },
          reapSessions: (keep) => {
            order.push(`keep ${[...keep].join(',')}`);
            return Promise.resolve([]);
          },
        } as RunExecutorOptions['workspace'],
        dataDir: data,
        locks,
        adapters: { claude: new ClaudeCodeAdapter(), codex: new CodexAdapter() },
        image: 'img',
        masterUrl: 'http://master.example.com:3100',
        nodeId: 'NODE1',
        runStateDir: join(tmp, 'run-state'),
        salvageRetryMs: [10],
        stopGraceMs: 10,
        accountWaitMs: 200,
        adoptSaveMs: 5,
        adoptRetryMs: 5,
        ...extra,
      }),
    close: () => rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  };
}

type Spec = Parameters<Runtime['start']>[0];
interface Box {
  runId: string;
  labels: Record<string, string>;
  log: string[];
  exit?: RuntimeExit;
  wake: Set<() => void>;
  input: string[];
  inputEnded: boolean;
  stops: number[];
}

/** Docker-like run containers that outlive the node process: a later executor adopts them by id. */
export class Containers implements Runtime {
  constructor(readonly name = 'docker') {}
  readonly capabilities = {
    isolation: 'container' as const,
    resourceLimits: true,
    networkPolicy: true,
    gpu: false,
    inspect: true,
  };
  readonly boxes = new Map<string, Box>();
  readonly adopted: { id: string; skipLines?: number; cursor?: string; stdinDir?: string }[] = [];
  private n = 0;
  private generation = 0;
  start(spec: Spec): Promise<RuntimeHandle> {
    const id = `c${++this.n}`;
    this.boxes.set(id, {
      runId: spec.runId,
      labels: { ...spec.labels },
      log: [],
      wake: new Set(),
      input: [],
      inputEnded: false,
      stops: [],
    });
    return Promise.resolve(this.handle(id, 0, spec.stdinOpen === true));
  }
  box(id = 'c1'): Box {
    return this.boxes.get(id)!;
  }
  print(id: string, ...lines: string[]): void {
    this.box(id).log.push(...lines);
    this.notify(id);
  }
  finish(id: string, exitCode: number): void {
    this.box(id).exit ??= { exitCode, killed: false };
    this.notify(id);
  }
  /** The node process died: its handles never see more output. */
  detachAll(): void {
    this.generation++;
  }
  list(): Promise<RuntimeInstance[]> {
    return Promise.resolve(
      [...this.boxes].map(([id, b]) => ({
        id,
        runId: b.runId,
        state: b.exit ? ('exited' as const) : ('running' as const),
        labels: b.labels,
      })),
    );
  }
  adopt(
    id: string,
    opts: { skipLines?: number; cursor?: string; stdinDir?: string } = {},
  ): Promise<RuntimeHandle & { running: boolean }> {
    if (!this.boxes.has(id)) return Promise.reject(new Error(`no such container: ${id}`));
    this.adopted.push({ id, ...opts });
    const at = /^at:(\d+)$/.exec(opts.cursor ?? '');
    return Promise.resolve(this.handle(id, at ? Number(at[1]) : (opts.skipLines ?? 0), !!opts.stdinDir));
  }
  exitOf(id: string): Promise<Pick<RuntimeExit, 'exitCode' | 'oom'>> {
    const { exitCode = null, oom } = this.box(id).exit ?? {};
    return Promise.resolve({ exitCode, ...(oom ? { oom } : {}) });
  }
  private notify(id: string): void {
    const box = this.box(id);
    for (const w of box.wake) w();
    box.wake.clear();
  }
  private handle(id: string, skip: number, input = false): RuntimeHandle & { running: boolean } {
    const box = this.box(id);
    let i = skip;
    const host = this.name === 'host';
    const gen = this.generation;
    const alive = () => gen === this.generation;
    const next = () => new Promise<void>((r) => box.wake.add(r));
    const wait = async (): Promise<RuntimeExit> => {
      while (!box.exit) await next();
      if (!alive()) await new Promise(() => undefined);
      return box.exit;
    };
    return {
      id,
      running: !box.exit,
      ...(host ? { cursor: () => `at:${i}` } : {}),
      ...(input
        ? {
            write: (data: string) => {
              if (!alive() || box.inputEnded) return false;
              box.input.push(data);
              return true;
            },
            endInput: () => {
              if (alive()) box.inputEnded = true;
            },
          }
        : {}),
      async *output() {
        for (;;) {
          if (!alive()) await new Promise(() => undefined);
          if (i < box.log.length) {
            yield box.log[i++]!;
            continue;
          }
          if (box.exit) return;
          await next();
        }
      },
      wait,
      stop: (graceMs: number) => {
        box.stops.push(graceMs);
        box.exit ??= { exitCode: 130, killed: graceMs === 0, signal: 'SIGINT' };
        this.notify(id);
        return wait();
      },
      exec: () => Promise.resolve('VIBEM_AUTOCOMMIT none\n'),
    } as RuntimeHandle & { running: boolean };
  }
}

/** The node process dies hard: no more output reaches it and it writes no more state. */
export function die(ex: RunExecutor, boxes: Containers): void {
  boxes.detachAll();
  for (const e of (ex as unknown as { active: Map<string, { track?: { timer?: NodeJS.Timeout } }> }).active.values()) {
    clearInterval(e.track?.timer);
    e.track = undefined;
  }
}

// Claude stream-json lines.
export const init = (id = 'S1') => JSON.stringify({ type: 'system', subtype: 'init', session_id: id });
export const text = (t: string) =>
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: t }] } });
export const tool = (name: string, input: object, id = 't1') =>
  JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  });
export const result = (t: string, session = 'S1') =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: t, session_id: session });

/**
 * What a fake systemd runs for a unit's properties: the staged script ({@link HOST_SCRIPT}) read at its source, with
 * every word that is the target of a bind (the io dir, staged files) replaced by its source on this machine.
 */
export function unitCommand(props: readonly string[]): string[] {
  const binds = props
    .map((p) => /^Bind(?:ReadOnly)?Paths=(.*?):(.*)$/.exec(p))
    .filter((m) => m !== null)
    .map((m) => ({ source: m[1]!, target: m[2]! }));
  let script = readFileSync(binds.find((b) => b.target === HOST_SCRIPT)!.source, 'utf8');
  for (const b of binds) script = script.replaceAll(`'${b.target}'`, () => `'${b.source}'`);
  return ['/bin/sh', '-c', script];
}

/**
 * A fake systemd: `systemd-run` starts the unit's command locally with the -E env, its stdout and stderr appended to
 * the unit's StandardOutput/StandardError files and `/vibem/io` mapped to its BindPaths source; `systemctl show`
 * reports the process (running, failed with its status, gone after exit 0). `systemctl kill` sends the signal.
 */
export function fakeSystemd(show: (unit: string, live: boolean) => Partial<Record<string, string>> = () => ({})) {
  const calls: string[][] = [];
  const units = new Map<
    string,
    { child: ChildProcess; exit?: { code: number | null; signal: NodeJS.Signals | null } }
  >();
  const startUnit = (argv: readonly string[]) => {
    const unit = argv[argv.indexOf('--unit') + 1]!;
    const at = argv.indexOf('--');
    const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
    const props: string[] = [];
    for (let i = 0; i < at; i++) {
      if (argv[i] === '-E') {
        const kv = argv[i + 1]!;
        env[kv.slice(0, kv.indexOf('='))] = kv.slice(kv.indexOf('=') + 1);
      }
      if (argv[i] === '-p') props.push(argv[i + 1]!);
    }
    const prop = (k: string) => props.find((p) => p.startsWith(`${k}=`))?.slice(k.length + 1);
    const cmd = unitCommand(props);
    const out = openSync(prop('StandardOutput')!.replace(/^append:/, ''), 'a');
    const err = openSync(prop('StandardError')!.replace(/^append:/, ''), 'a');
    const child = spawn(cmd[0]!, cmd.slice(1), {
      stdio: ['ignore', out, err],
      env,
      cwd: tmpdir(),
      detached: true, // a process group of its own: the unit's cgroup
    });
    closeSync(out);
    closeSync(err);
    const u: { child: ChildProcess; exit?: { code: number | null; signal: NodeJS.Signals | null } } = { child };
    units.set(unit, u);
    child.on('exit', (code, signal) => (u.exit = { code, signal }));
  };
  const state = (unit: string): Record<string, string> => {
    const u = units.get(unit);
    if (!u) return { LoadState: 'not-found', ActiveState: 'inactive' };
    if (!u.exit) return { LoadState: 'loaded', ActiveState: 'active', MainPID: `${u.child.pid ?? 0}` };
    if (u.exit.signal) {
      const signo = { SIGINT: 2, SIGKILL: 9, SIGTERM: 15 }[u.exit.signal as string] ?? 9;
      return {
        LoadState: 'loaded',
        ActiveState: 'failed',
        Result: 'signal',
        ExecMainCode: '2',
        ExecMainStatus: `${signo}`,
      };
    }
    if (u.exit.code === 0) return { LoadState: 'not-found', ActiveState: 'inactive' };
    return {
      LoadState: 'loaded',
      ActiveState: 'failed',
      Result: 'exit-code',
      ExecMainCode: '1',
      ExecMainStatus: `${u.exit.code}`,
    };
  };
  const killUnit = (unit: string, signal: NodeJS.Signals) => {
    const u = units.get(unit);
    if (!u || u.exit || !u.child.pid) return;
    try {
      process.kill(-u.child.pid, signal);
    } catch {
      // gone
    }
  };
  const commands: HostCommands = {
    spawn(argv) {
      const at = argv.indexOf('--');
      return spawn(argv[at + 1]!, argv.slice(at + 2), { stdio: 'pipe' });
    },
    async run(argv) {
      calls.push([...argv]);
      if (argv[0] === 'systemd-run') {
        startUnit(argv);
        return { code: 0, stdout: '', stderr: '' };
      }
      if (argv[1] === 'kill') {
        const sig = (argv.find((a) => a.startsWith('--signal=')) ?? '--signal=SIGTERM').slice('--signal='.length);
        killUnit(argv.at(-1)!.replace(/\.service$/, ''), (sig.startsWith('SIG') ? sig : `SIG${sig}`) as NodeJS.Signals);
        return { code: 0, stdout: '', stderr: '' };
      }
      const unit = argv[2]?.replace(/\.service$/, '') ?? '';
      if (argv[1] === 'show') {
        const u = units.get(unit);
        const s = { ...state(unit), ...show(unit, !!u && !u.exit) };
        return {
          code: 0,
          stdout: Object.entries(s)
            .map(([k, v]) => `${k}=${v}`)
            .join('\n'),
          stderr: '',
        };
      }
      if (argv[1] === 'reset-failed' && units.get(unit)?.exit) units.delete(unit);
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  return {
    commands,
    calls,
    units,
    killAll: () => {
      for (const u of units.keys()) killUnit(u, 'SIGKILL');
    },
  };
}

/** Commands of a node process that dies on `die()`: its calls never answer any more. */
export function mortal(commands: HostCommands) {
  let dead = false;
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  return {
    die: () => void (dead = true),
    /**
     * Answers the calls held since the death, so what is left of the dead agent ends. Without it its output loop polls
     * on in the reused test worker and its timers land on the fake clock of a later file (VM-3172).
     */
    bury: () => release(),
    commands: {
      spawn: (argv: readonly string[]) => commands.spawn(argv),
      run: async (argv: readonly string[]) => {
        if (dead) await released;
        return commands.run(argv);
      },
    } satisfies HostCommands,
  };
}

export async function collect(h: { output(): AsyncIterable<string> }): Promise<string[]> {
  const out: string[] = [];
  for await (const l of h.output()) out.push(l);
  return out;
}

export { existsSync };
