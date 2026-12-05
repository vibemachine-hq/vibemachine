/**
 * The node update smoke's tiny run (task VM-468, `node.smoke_run`): after a node update the master asks the node to
 * start `echo hello` through its run runtime — a one-off container of the run image (no network, 64 MB, no
 * capabilities, removed afterwards) — or, in the test-only replay mode (task VM-266), a replayed session. No provider,
 * no account, no workspace: it proves that the updated node can start, watch and end a run container.
 */
import { randomBytes } from 'node:crypto';
import type { NodeSmokeRunResult, Runtime } from '@vibem/shared';
import { managedLabels, VIBEM_LABELS } from '@vibem/shared/node';

export const SMOKE_RUN_TIMEOUT_MS = 60_000;
const OUTPUT_LINES = 20;

export interface SmokeRunOptions {
  runtime: Runtime;
  /** The image when the master names none (the node's own run image). */
  image: () => string;
  nodeId?: string;
  timeoutMs?: number;
  now?: () => number;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500);

/** Runs the hello session; never throws (the result says what failed). */
export async function smokeRun(opts: SmokeRunOptions, input: { image?: string }): Promise<NodeSmokeRunResult> {
  const now = opts.now ?? Date.now;
  const replay = opts.runtime.name === 'replay';
  const image = replay ? null : (input.image ?? opts.image());
  const started = now();
  const result = (r: Partial<NodeSmokeRunResult>): NodeSmokeRunResult => ({
    ok: false,
    runtime: opts.runtime.name,
    image,
    exit_code: null,
    output: [],
    duration_ms: Math.max(0, Math.round(now() - started)),
    error: null,
    ...r,
  });
  let handle;
  try {
    handle = await opts.runtime.start({
      runId: `smoke-${randomBytes(6).toString('hex')}`,
      ...(image ? { image } : {}),
      argv: ['sh', '-c', 'echo hello'],
      env: { HOME: '/tmp' },
      cwd: '/tmp',
      network: 'none',
      limits: { memoryMb: 64, cpus: 0.5, pids: 32 },
      labels: {
        ...managedLabels({ kind: 'job', createdBy: 'system' }),
        ...(opts.nodeId ? { [VIBEM_LABELS.node]: opts.nodeId } : {}),
      },
    });
  } catch (err) {
    return result({ error: `the hello run did not start: ${message(err)}` });
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void handle.stop(2000).catch(() => undefined);
  }, opts.timeoutMs ?? SMOKE_RUN_TIMEOUT_MS);
  const lines: string[] = [];
  try {
    for await (const line of handle.output()) {
      lines.push(line.slice(0, 2000));
      if (lines.length > OUTPUT_LINES) lines.shift();
    }
    const exit = await handle.wait();
    const said = replay || lines.some((l) => l.trim() === 'hello');
    const ok = !timedOut && exit.exitCode === 0 && said;
    return result({
      ok,
      exit_code: exit.exitCode,
      output: lines,
      error: ok
        ? null
        : timedOut
          ? `took longer than ${Math.round((opts.timeoutMs ?? SMOKE_RUN_TIMEOUT_MS) / 1000)} s`
          : exit.oom
            ? 'killed for its memory limit'
            : exit.exitCode !== 0
              ? `exit ${exit.exitCode ?? exit.signal ?? '?'}`
              : 'it did not print hello',
    });
  } catch (err) {
    return result({ exit_code: null, output: lines, error: `the hello run failed: ${message(err)}` });
  } finally {
    clearTimeout(timer);
  }
}
