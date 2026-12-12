/**
 * Test-only replay mode of a node (task VM-266, cluster tests): `VIBEM_TEST_FAKE_RUNTIME=<transcript.jsonl>` makes the
 * node run every session by replaying that recorded provider transcript (the agent-adapters fixtures) instead of
 * starting a container — so node containers without Docker, without a provider CLI download and without provider
 * limits can take runs. The workspace is an empty directory (no clone) and provider CLIs are "installed" as a version
 * stamp. Refused unless `VIBEM_TESTING=1` is set too: a production node never fakes its runs by a stray variable.
 * `VIBEM_TEST_FAKE_RUNTIME_DELAY_MS` holds each session that long before its output (placement tests need busy nodes).
 * `VIBEM_TEST_FAKE_RUNTIME_LINE_MS` spaces its lines (VM-1661: the cluster test restarts the node in the middle; the
 * sessions live in the data dir, so the restarted node re-adopts them like run containers; `VIBEM_TEST_FAKE_RUNTIME_ADOPT=0`
 * keeps them in memory: they end with the process, like host runs).
 *
 * `VIBEM_TEST_FAKE_RUNTIME=scripted` (task VM-1546) is the scripted variant: sessions are node child processes
 * ({@link ProcessRuntime}) of the mock provider CLIs (`@vibem/agent-adapters/testkit`, installed as tool version
 * `mock`) in a real session workspace — cloned through the master's git proxy like any run. The scenario follows the
 * run mode: `replay-dev` commits a file, pushes the run branch through the proxy and sends the task to review,
 * `replay-test` verifies it, so dev run → merge → test run can be rehearsed on a joined node without a provider.
 * `VIBEM_TEST_SCRIPTED_<MODE>=<scenario name|path>` replaces a mode's scenario (other modes: `happy`).
 */
import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  Runtime,
  RuntimeCapabilities,
  RuntimeExit,
  RuntimeHandle,
  RuntimeInstance,
  RuntimeSpec,
} from '@vibem/shared';
import type { PreparedWorkspace } from './workspace.js';
import type { ToolInstaller, ToolRegistry } from './tools.js';
import { ProcessRuntime } from './process-runtime.js';

export interface FakeRunMode {
  /** The transcript replayed by every session (JSONL lines of the provider's stream). */
  transcript: string;
  delayMs: number;
  /** Time between the transcript's lines (VM-1661: a session long enough to restart its node in the middle). */
  lineMs?: number;
}

/**
 * The replay mode from the env: null when off; an Error when asked for without the test flag (the node refuses to
 * start, see `vibem-node run`).
 */
export function fakeRunMode(
  env: Readonly<Record<string, string | undefined>>,
): { file: string; delayMs: number; lineMs?: number } | { scripted: true } | null | Error {
  const file = env.VIBEM_TEST_FAKE_RUNTIME?.trim();
  if (!file) return null;
  if (env.VIBEM_TESTING !== '1') {
    return new Error(
      'VIBEM_TEST_FAKE_RUNTIME is a test knob (runs replay a recorded transcript instead of running); it is refused ' +
        'without VIBEM_TESTING=1 — unset it on a real node',
    );
  }
  if (file === SCRIPTED) return { scripted: true };
  const delayMs = Math.max(0, Number(env.VIBEM_TEST_FAKE_RUNTIME_DELAY_MS) || 0);
  const lineMs = Math.max(0, Number(env.VIBEM_TEST_FAKE_RUNTIME_LINE_MS) || 0);
  return { file, delayMs, ...(lineMs ? { lineMs } : {}) };
}

/** A replayed session on disk (VM-1661): its timing, so a restarted node re-adopts it like a run container. */
interface ReplaySession {
  id: string;
  runId: string;
  labels: Record<string, string>;
  startedAt: number;
  delayMs: number;
  lineMs: number;
  stopped?: boolean;
}

/**
 * A runtime whose sessions print the transcript and exit 0; `stop` ends them early (exit 130). A session is driven by
 * the clock — line `i` is due `delayMs + i × lineMs` after its start, the exit with the last line — and, with a state
 * dir, kept on disk until its exit is collected: like a run container it outlives the node process, and the next one
 * re-adopts it (VM-1661).
 */
export class ReplayRuntime implements Runtime {
  readonly name = 'replay';
  readonly capabilities: RuntimeCapabilities = {
    isolation: 'process',
    resourceLimits: false,
    networkPolicy: false,
    gpu: false,
    inspect: false,
  };
  private readonly live = new Map<string, ReplaySession>();
  private readonly wakers = new Map<string, Set<() => void>>();
  /** Specs of the sessions started (tests). */
  readonly started: RuntimeSpec[] = [];
  private readonly lines: string[];

  /** Re-adopts a session of a previous process; only with a state dir (without one the sessions end with the process). */
  readonly adopt?: (id: string, opts?: { skipLines?: number }) => Promise<RuntimeHandle & { running: boolean }>;

  constructor(
    private readonly mode: FakeRunMode,
    private readonly stateDir?: string,
    private readonly now: () => number = Date.now,
  ) {
    this.lines = mode.transcript.split('\n').filter((l) => l.trim());
    if (stateDir) this.adopt = (id, opts) => this.adoptSession(id, opts);
  }

  async start(spec: RuntimeSpec): Promise<RuntimeHandle> {
    this.started.push(spec);
    const session: ReplaySession = {
      id: `replay-${spec.runId}`,
      runId: spec.runId,
      labels: { ...spec.labels },
      startedAt: this.now(),
      delayMs: this.mode.delayMs,
      lineMs: this.mode.lineMs ?? 0,
    };
    this.live.set(session.id, session);
    await this.save(session);
    return {
      ...this.handle(session, 0),
      ...(spec.stdinOpen ? { write: () => true, endInput: () => undefined } : {}),
    };
  }

  private async adoptSession(
    id: string,
    opts: { skipLines?: number } = {},
  ): Promise<RuntimeHandle & { running: boolean }> {
    const session = this.live.get(id) ?? (await this.load(id));
    if (!session) throw new Error(`no replay session ${id}`);
    this.live.set(id, session);
    return { ...this.handle(session, opts.skipLines ?? 0), running: !this.over(session) };
  }

  async list(): Promise<RuntimeInstance[]> {
    if (this.stateDir) {
      for (const name of await readdir(this.stateDir).catch(() => [] as string[])) {
        const id = name.replace(/\.json$/, '');
        if (!this.live.has(id)) {
          const s = await this.load(id);
          if (s) this.live.set(id, s);
        }
      }
    }
    return [...this.live.values()]
      .filter((s) => !this.over(s))
      .map((s) => ({ id: s.id, runId: s.runId, state: 'running' as const, labels: s.labels }));
  }

  private end(s: ReplaySession): number {
    return s.startedAt + s.delayMs + Math.max(0, this.lines.length - 1) * s.lineMs;
  }

  private over(s: ReplaySession): boolean {
    return s.stopped === true || this.now() >= this.end(s);
  }

  /** Waits until `at` or a stop of the session; true when it was not stopped. */
  private async until(s: ReplaySession, at: number): Promise<boolean> {
    while (!s.stopped && this.now() < at) {
      await new Promise<void>((resolve) => {
        const set = this.wakers.get(s.id) ?? new Set();
        this.wakers.set(s.id, set);
        const timer = setTimeout(
          () => {
            set.delete(wake);
            resolve();
          },
          Math.min(at - this.now(), 60_000),
        );
        timer.unref?.();
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        set.add(wake);
      });
    }
    return !s.stopped;
  }

  private handle(s: ReplaySession, skip: number): RuntimeHandle {
    const lines = this.lines;
    let exited: Promise<RuntimeExit> | undefined;
    const done = (): Promise<RuntimeExit> =>
      (exited ??= (async () => {
        const ok = await this.until(s, this.end(s));
        this.live.delete(s.id);
        if (this.stateDir) await rm(join(this.stateDir, `${s.id}.json`), { force: true });
        return ok ? { exitCode: 0, killed: false } : { exitCode: 130, killed: true, signal: 'SIGINT' };
      })());
    const until = this.until.bind(this);
    return {
      id: s.id,
      async *output() {
        for (let i = skip; i < lines.length; i++) {
          if (!(await until(s, s.startedAt + s.delayMs + i * s.lineMs))) return;
          yield lines[i]!;
        }
      },
      wait: done,
      stop: async () => {
        s.stopped = true;
        await this.save(s);
        for (const wake of this.wakers.get(s.id) ?? []) wake();
        this.wakers.delete(s.id);
        return done();
      },
    };
  }

  private async save(s: ReplaySession): Promise<void> {
    if (!this.stateDir) return;
    await mkdir(this.stateDir, { recursive: true });
    await writeFile(join(this.stateDir, `${s.id}.json`), JSON.stringify(s));
  }

  private async load(id: string): Promise<ReplaySession | undefined> {
    if (!this.stateDir || !/^replay-[0-9A-Z]+$/.test(id)) return undefined;
    try {
      return JSON.parse(await readFile(join(this.stateDir, `${id}.json`), 'utf8')) as ReplaySession;
    } catch {
      return undefined;
    }
  }
}

/** An empty session directory instead of a checkout (no git, no remotes). */
export function replayWorkspace(root: string): {
  prepare(input: { sessionId: string; asRoot?: boolean }): Promise<PreparedWorkspace>;
} {
  return {
    async prepare(input) {
      const dir = join(root, input.sessionId, 'ws');
      const metaDir = join(root, input.sessionId, 'meta');
      await mkdir(dir, { recursive: true });
      await mkdir(metaDir, { recursive: true });
      const user = process.getuid && process.getgid ? `${process.getuid()}:${process.getgid()}` : '1000:1000';
      return {
        sessionId: input.sessionId,
        dir,
        metaDir,
        mounts: [],
        user: input.asRoot ? '0:0' : user,
        repos: [],
        env: {},
      };
    },
  };
}

/** Provider CLIs "installed" as a version stamp only (nothing is downloaded). */
export const replayTools: { registry: ToolRegistry; installer: ToolInstaller } = {
  registry: { latest: () => Promise.resolve('0.0.0-replay') },
  installer: {
    async install(_pkg, version, dir) {
      await mkdir(join(dir, 'bin'), { recursive: true });
      await writeFile(join(dir, 'bin', 'VERSION'), `replay ${version}\n`);
    },
    smoke: (dir) => readFile(join(dir, 'bin', 'VERSION'), 'utf8'),
  },
};

/** Reads the transcript of the replay mode. */
export async function loadFakeRunMode(mode: { file: string; delayMs: number; lineMs?: number }): Promise<FakeRunMode> {
  return {
    transcript: await readFile(mode.file, 'utf8'),
    delayMs: mode.delayMs,
    ...(mode.lineMs ? { lineMs: mode.lineMs } : {}),
  };
}

/** `VIBEM_TEST_FAKE_RUNTIME=scripted`: the scripted replay mode (task VM-1546). */
export const SCRIPTED = 'scripted';

/** The mock scenario per run mode in the scripted mode; other modes play `happy`. */
export const SCRIPTED_SCENARIOS: Readonly<Record<string, string>> = { dev: 'replay-dev', test: 'replay-test' };

/** The scenario a scripted session of `mode` plays: `VIBEM_TEST_SCRIPTED_<MODE>`, else the mode's built-in one. */
export function scriptedScenario(mode: string, env: Readonly<Record<string, string | undefined>>): string {
  const own = env[`VIBEM_TEST_SCRIPTED_${mode.toUpperCase()}`]?.trim();
  return own || SCRIPTED_SCENARIOS[mode] || 'happy';
}

/**
 * The scripted mode's runtime: each session is a child process of the node (the mock CLI the run's argv names, mapped
 * from the container paths to the node's), playing the scenario of its run mode. `root` holds the per-session HOME and
 * the mock CLIs' session state (for resumes).
 */
export function scriptedRuntime(root: string, env: Readonly<Record<string, string | undefined>>): ProcessRuntime {
  return new ProcessRuntime({
    name: 'scripted',
    root: join(root, 'sessions'),
    envFor: (spec) => ({
      VIBEM_MOCK_SCENARIO: scriptedScenario(spec.labels?.['vibem.mode'] ?? 'dev', env),
      VIBEM_MOCK_STATE_DIR: join(root, 'mock-state'),
    }),
  });
}

/** Tool version of the mock CLIs in the scripted mode (the tool manager takes semver only). */
export const SCRIPTED_TOOL_VERSION = '0.0.0-mock';

/** The mock CLI a tool package installs as (`@openai/codex` → codex, `@anthropic-ai/claude-code` → claude). */
function mockTool(pkg: string): 'claude' | 'codex' {
  return /claude/i.test(pkg) ? 'claude' : 'codex';
}

/**
 * Provider CLIs of the scripted mode: the test kit's mock `claude`/`codex` as tool version `mock` (copied with its
 * `yaml` dependency, so the install is self-contained), smoke-tested like a real install (`--version`).
 */
export const scriptedTools: { registry: ToolRegistry; installer: ToolInstaller } = {
  registry: { latest: () => Promise.resolve(SCRIPTED_TOOL_VERSION) },
  installer: {
    async install(pkg, _version, dir) {
      const kit = (await import('@vibem/agent-adapters/testkit')) as {
        installMockTools(prefix: string, opts: { tools: ('claude' | 'codex')[] }): unknown;
      };
      kit.installMockTools(dir, { tools: [mockTool(pkg)] });
    },
    // The mocks print `codex-cli mock` / `mock (Claude Code)`; the tool manager wants the semver it installed.
    smoke: (dir, bin) =>
      new Promise((resolve, reject) =>
        execFile(join(dir, 'bin', bin), ['--version'], { timeout: 30_000 }, (err, stdout) =>
          err
            ? reject(err)
            : /\bmock\b/.test(stdout)
              ? resolve(`${SCRIPTED_TOOL_VERSION} (${stdout.trim()})`)
              : reject(new Error(`not the mock CLI: ${stdout.trim().slice(0, 200)}`)),
        ),
      ),
  },
};
