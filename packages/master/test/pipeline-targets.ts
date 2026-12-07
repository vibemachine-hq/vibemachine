/**
 * A fake pipeline target for tests (task VM-988): runs a step's command with `sh -c` on this machine in a temp
 * directory with the step's env and a `$VIBEM_OUTPUT` file, streams its output and kills it when the step is aborted.
 * Stands in for the node, ssh and docker targets (VM-848) so the executor is tested with real processes.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineStepContext, PipelineTargetRunner } from '../src/pipelines/targets.js';

export interface ShellTarget extends PipelineTargetRunner {
  /** Every attempt: step, attempt, env it got (for assertions). */
  calls: { step: string; attempt: number; env: Readonly<Record<string, string>> }[];
  /** Run ids whose shared directory was removed. */
  cleaned: string[];
}

/** `dir` is the steps' working directory (shared by every run, so tests can leave flags there). */
export function shellTarget(dir: string): ShellTarget {
  const target: ShellTarget = {
    calls: [],
    cleaned: [],
    run(ctx: PipelineStepContext) {
      target.calls.push({ step: ctx.step.name, attempt: ctx.attempt, env: ctx.env });
      const out = mkdtempSync(join(tmpdir(), 'vibem-pipeline-out-'));
      const file = join(out, 'output');
      writeFileSync(file, '');
      return new Promise((resolve, reject) => {
        const child = spawn('sh', ['-c', ctx.step.run ?? 'true'], {
          cwd: dir,
          env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...ctx.env, VIBEM_OUTPUT: file },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        });
        const kill = () => {
          try {
            process.kill(-child.pid!, 'SIGKILL');
          } catch {
            // already gone
          }
        };
        ctx.signal.addEventListener('abort', kill, { once: true });
        child.stdout.on('data', (b: Buffer) => ctx.log(b.toString()));
        child.stderr.on('data', (b: Buffer) => ctx.log(b.toString()));
        child.on('error', reject);
        child.on('close', (code) => {
          ctx.signal.removeEventListener('abort', kill);
          const output = readFileSync(file, 'utf8');
          rmSync(out, { recursive: true, force: true });
          resolve({ exit_code: code ?? 137, output });
        });
      });
    },
    cleanup(runId: string) {
      target.cleaned.push(runId);
      return Promise.resolve();
    },
  };
  return target;
}
