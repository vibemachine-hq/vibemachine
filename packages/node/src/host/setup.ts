/**
 * Host setup scripts (task VM-33, SPEC §3.4): a project's `host_setup` config text runs once per node and script hash
 * before the project's host runs, inside a host unit like the run's own (same user, mounts, env, limits). The node
 * keeps the last good hash per project in its runtime state dir; a changed script runs again, a failed one runs again
 * at the next host run. Concurrent host runs of one project share one execution.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Runtime, RuntimeSpec } from '@vibem/shared';

/** Where the script is staged inside the unit (read-only bind). */
export const HOST_SETUP_PATH = '/tmp/vibem-host-setup.sh';
/** Lines of output kept for the run log and the failure reason. */
const TAIL_LINES = 40;

export interface HostSetupOutcome {
  /** false: this hash already ran on this node. */
  ran: boolean;
  ok: boolean;
  exitCode?: number | null;
  /** Last lines of the script's output. */
  tail?: string;
}

export class HostSetups {
  private readonly running = new Map<string, Promise<HostSetupOutcome>>();

  constructor(private readonly dir: string) {}

  private file(projectId: string): string {
    return join(this.dir, `${projectId.replace(/[^A-Za-z0-9_-]/g, '_')}.sha256`);
  }

  /** The hash that last ran successfully for the project, or null. */
  async done(projectId: string): Promise<string | null> {
    return (await readFile(this.file(projectId), 'utf8').catch(() => '')).trim() || null;
  }

  /**
   * Runs the script when its hash has not run successfully on this node yet. `base` = the run's own spec (user,
   * mounts, env, limits); the script runs as `sh -e` in its working directory.
   */
  async ensure(
    projectId: string,
    setup: { script: string; sha256: string },
    runtime: Runtime,
    base: RuntimeSpec,
  ): Promise<HostSetupOutcome> {
    if ((await this.done(projectId)) === setup.sha256) return { ran: false, ok: true };
    const key = `${projectId}:${setup.sha256}`;
    let pending = this.running.get(key);
    if (!pending) {
      pending = this.execute(projectId, setup, runtime, base).finally(() => this.running.delete(key));
      this.running.set(key, pending);
    }
    return pending;
  }

  private async execute(
    projectId: string,
    setup: { script: string; sha256: string },
    runtime: Runtime,
    base: RuntimeSpec,
  ): Promise<HostSetupOutcome> {
    const spec: RuntimeSpec = {
      ...base,
      runId: `${base.runId}-setup`,
      argv: ['/bin/sh', '-e', HOST_SETUP_PATH],
      files: { [HOST_SETUP_PATH]: setup.script },
    };
    delete spec.stdin;
    delete spec.stdinOpen;
    const lines: string[] = [];
    let exit;
    try {
      const handle = await runtime.start(spec);
      for await (const line of handle.output()) {
        lines.push(line);
        if (lines.length > TAIL_LINES) lines.shift();
      }
      exit = await handle.wait();
    } catch (err) {
      return { ran: true, ok: false, exitCode: null, tail: (err as Error).message };
    }
    const tail = lines.join('\n');
    if (exit.exitCode !== 0) return { ran: true, ok: false, exitCode: exit.exitCode, tail };
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.file(projectId), `${setup.sha256}\n`);
    return { ran: true, ok: true, exitCode: 0, tail };
  }
}
