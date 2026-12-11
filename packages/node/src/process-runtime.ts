/**
 * Test runtime (task 218, the master's scenario suite; task VM-1546, the node's scripted replay mode): runs a session's
 * argv as a local child process instead of a container, so the mock CLIs really execute their tool calls (shell, file
 * edits, git commits, `vibem …`) without Docker. Mount targets (`/vibem/tools`, `/vibem/cli`, …) are mapped to their
 * host sources in argv, env and cwd; files the spec places at container paths go into a per-run directory. No
 * isolation and no limits — tests only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Runtime, RuntimeExit, RuntimeHandle, RuntimeInstance, RuntimeSpec } from '@vibem/shared';

export interface ProcessRuntimeOptions {
  /** Per-run scratch root (HOME, files of the spec). */
  root: string;
  /** Extra env for a run (e.g. `VIBEM_MOCK_SCENARIO` chosen by the test); wins over the spec. */
  envFor?: (spec: RuntimeSpec) => Record<string, string> | Promise<Record<string, string>>;
  /** The runtime's name (default `process`). */
  name?: string;
}

export class ProcessRuntime implements Runtime {
  readonly name: string;
  readonly capabilities = {
    isolation: 'process' as const,
    resourceLimits: false,
    networkPolicy: false,
    gpu: false,
    inspect: true,
  };
  readonly started: RuntimeSpec[] = [];
  private readonly instances = new Map<string, RuntimeInstance & { child: ChildProcess; closed: boolean }>();
  private counter = 0;

  constructor(private readonly opts: ProcessRuntimeOptions) {
    this.name = opts.name ?? 'process';
  }

  async start(spec: RuntimeSpec): Promise<RuntimeHandle> {
    this.started.push(spec);
    const id = `proc-${++this.counter}`;
    const scratch = join(this.opts.root, id);
    const home = join(scratch, 'home');
    mkdirSync(home, { recursive: true });
    // Longest target first, so `/vibem/cache-seed` is not mapped as `/vibem/cache` + `-seed`.
    const pairs: [string, string][] = (spec.mounts ?? [])
      .filter((m) => (m.type ?? 'bind') === 'bind' && m.target !== m.source)
      .map((m) => [m.target, m.source] as [string, string]);
    for (const path of Object.keys(spec.files ?? {})) pairs.push([path, join(scratch, 'files', path)]);
    pairs.sort((a, b) => b[0].length - a[0].length);
    const map = (s: string) => {
      let out = s;
      for (const [target, source] of pairs) out = out.split(target).join(source);
      return out;
    };
    for (const [path, content] of Object.entries(spec.files ?? {})) {
      const host = join(scratch, 'files', path);
      mkdirSync(dirname(host), { recursive: true });
      writeFileSync(host, content);
    }
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries({ ...spec.env, ...spec.secretEnv })) env[k] = map(v);
    // The host's node (the mock CLIs and the vibem bundle are `#!/usr/bin/env node` scripts) and git/sh.
    env.PATH = [env.PATH ?? '', dirname(process.execPath), process.env.PATH ?? ''].filter(Boolean).join(':');
    env.HOME = home;
    env.GIT_CONFIG_NOSYSTEM = '1';
    Object.assign(env, await this.opts.envFor?.(spec));
    const [cmd, ...args] = spec.argv.map(map);
    const child = spawn(cmd!, args, {
      cwd: map(spec.cwd),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    const instance: RuntimeInstance & { child: ChildProcess; closed: boolean } = {
      id,
      runId: spec.runId,
      state: 'running',
      labels: { ...spec.labels },
      child,
      closed: false,
    };
    child.once('close', () => (instance.closed = true));
    this.instances.set(id, instance);

    const queue: string[] = [];
    let wake: (() => void) | null = null;
    let open = 2;
    const push = (line: string) => {
      queue.push(line);
      wake?.();
    };
    for (const stream of [child.stdout!, child.stderr!]) {
      const rl = createInterface({ input: stream, crlfDelay: Infinity });
      rl.on('line', push);
      rl.on('close', () => {
        open--;
        wake?.();
      });
    }
    child.stdin!.on('error', () => undefined);
    if (spec.stdinOpen) {
      if (spec.stdin) child.stdin!.write(spec.stdin);
    } else if (spec.stdin !== undefined) child.stdin!.end(spec.stdin);
    else child.stdin!.end();

    let killed = false;
    const done = new Promise<RuntimeExit>((resolve) => {
      child.on('error', (err) => {
        push(`process runtime: ${err.message}`);
        resolve({ exitCode: 127, killed: false });
      });
      child.on('exit', (code, signal) => {
        instance.state = 'exited';
        resolve({ exitCode: code, ...(signal ? { signal } : {}), killed });
      });
    });
    const group = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        // already gone
      }
    };
    return {
      id,
      async *output() {
        for (;;) {
          while (queue.length) yield queue.shift()!;
          if (open === 0) return;
          await new Promise<void>((r) => (wake = r));
          wake = null;
        }
      },
      wait: () => done,
      ...(spec.stdinOpen
        ? {
            write: (data: string) => child.stdin!.writable && child.stdin!.write(data) !== undefined,
            endInput: () => {
              if (child.stdin!.writable) child.stdin!.end();
            },
          }
        : {}),
      stop: async (graceMs: number) => {
        if (instance.state === 'exited') return done;
        group('SIGINT');
        const timer = setTimeout(() => {
          killed = true;
          group('SIGKILL');
        }, graceMs);
        const exit = await done;
        clearTimeout(timer);
        return exit;
      },
    };
  }

  list(): Promise<RuntimeInstance[]> {
    return Promise.resolve(
      [...this.instances.values()].map(({ child: _child, ...i }) => ({ ...i, labels: { ...i.labels } })),
    );
  }

  /** Kills every process group still running and waits for its main process to exit (afterEach). */
  async killAll(): Promise<void> {
    const running = [...this.instances.values()].filter((i) => !i.closed);
    const exited = running.map((i) =>
      i.child.exitCode !== null
        ? Promise.resolve()
        : new Promise<void>((resolve) => i.child.once('exit', () => resolve())),
    );
    for (const i of running) {
      if (!i.child.pid) continue;
      try {
        process.kill(-i.child.pid, 'SIGKILL');
      } catch {
        // gone
      }
    }
    await Promise.all(exited);
  }
}
