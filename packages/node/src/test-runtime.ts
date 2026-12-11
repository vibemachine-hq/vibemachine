/**
 * Test-only replay mode of a node (task VM-266, cluster tests): `VIBEM_TEST_FAKE_RUNTIME=<transcript.jsonl>` makes the
 * node run every session by replaying that recorded provider transcript (the agent-adapters fixtures) instead of
 * starting a container — so node containers without Docker, without a provider CLI download and without provider
 * limits can take runs. The workspace is an empty directory (no clone) and provider CLIs are "installed" as a version
 * stamp. Refused unless `VIBEM_TESTING=1` is set too: a production node never fakes its runs by a stray variable.
 * `VIBEM_TEST_FAKE_RUNTIME_DELAY_MS` holds each session that long before its output (placement tests need busy nodes).
 *
 * `VIBEM_TEST_FAKE_RUNTIME=scripted` (task VM-1546) is the scripted variant: sessions are node child processes
 * ({@link ProcessRuntime}) of the mock provider CLIs (`@vibem/agent-adapters/testkit`, installed as tool version
 * `mock`) in a real session workspace — cloned through the master's git proxy like any run. The scenario follows the
 * run mode: `replay-dev` commits a file, pushes the run branch through the proxy and sends the task to review,
 * `replay-test` verifies it, so dev run → merge → test run can be rehearsed on a joined node without a provider.
 * `VIBEM_TEST_SCRIPTED_<MODE>=<scenario name|path>` replaces a mode's scenario (other modes: `happy`).
 */
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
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
}

/**
 * The replay mode from the env: null when off; an Error when asked for without the test flag (the node refuses to
 * start, see `vibem-node run`).
 */
export function fakeRunMode(
  env: Readonly<Record<string, string | undefined>>,
): { file: string; delayMs: number } | { scripted: true } | null | Error {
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
  return { file, delayMs };
}

/** A runtime whose sessions print the transcript and exit 0; `stop` ends them early (exit 130). */
export class ReplayRuntime implements Runtime {
  readonly name = 'replay';
  readonly capabilities: RuntimeCapabilities = {
    isolation: 'process',
    resourceLimits: false,
    networkPolicy: false,
    gpu: false,
    inspect: false,
  };
  private readonly live = new Map<string, RuntimeInstance>();
  /** Specs of the sessions started (tests). */
  readonly started: RuntimeSpec[] = [];

  constructor(private readonly mode: FakeRunMode) {}

  async start(spec: RuntimeSpec): Promise<RuntimeHandle> {
    this.started.push(spec);
    const id = `replay-${spec.runId}`;
    const instance: RuntimeInstance = { id, runId: spec.runId, state: 'running', labels: { ...spec.labels } };
    this.live.set(id, instance);
    let stopped = false;
    let wake: () => void = () => undefined;
    const lines = this.mode.transcript.split('\n').filter((l) => l.trim());
    const delay = this.mode.delayMs;
    const done = (async (): Promise<RuntimeExit> => {
      await new Promise<void>((r) => {
        wake = r;
        if (delay > 0) setTimeout(r, delay).unref();
        else r();
      });
      return stopped ? { exitCode: 130, killed: true, signal: 'SIGINT' } : { exitCode: 0, killed: false };
    })();
    void done.then(() => (instance.state = 'exited'));
    return {
      id,
      async *output() {
        const exit = await done;
        if (exit.exitCode === 0) for (const l of lines) yield l;
      },
      wait: () => done,
      async stop() {
        stopped = true;
        wake();
        return done;
      },
      ...(spec.stdinOpen ? { write: () => true, endInput: () => undefined } : {}),
    };
  }

  async list(): Promise<RuntimeInstance[]> {
    return [...this.live.values()].filter((i) => i.state === 'running');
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
export async function loadFakeRunMode(mode: { file: string; delayMs: number }): Promise<FakeRunMode> {
  return { transcript: await readFile(mode.file, 'utf8'), delayMs: mode.delayMs };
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
