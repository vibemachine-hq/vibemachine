/**
 * `registry.test` (protocol 29, task VM-206): log in to a container registry, push a tiny image and pull it back, then
 * report each step. Docker runs with a throwaway `--config` dir, so the login is never stored in the node's Docker
 * config, and the password goes in on stdin, never as an argument. Error text is scrubbed of the password before it
 * leaves the node.
 */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  NodeRegistryTestMessage,
  NodeRegistryTestResult,
  RegistryTestStepResult,
  RegistryTestVerdict,
} from '@vibem/shared';
import { untrustedHint } from './registry-trust.js';

export type RegistryTestInput = Omit<NodeRegistryTestMessage, 'type' | 'request_id'>;

/** One docker CLI call: exit code and combined output. */
export interface RegistryDocker {
  run(
    args: string[],
    opts: { configDir: string; stdin?: string; cwd?: string },
  ): Promise<{ code: number; out: string }>;
}

const UNREACHABLE =
  /no such host|connection refused|i\/o timeout|timeout|timed out|network is unreachable|dial tcp|tls:|x509|server gave HTTP response to HTTPS client|no route to host|EOF/i;
const DENIED = /denied|unauthorized|forbidden|\b40[13]\b|insufficient_scope|authentication required/i;
/** Docker refuses a plain-HTTP registry it was not told to trust (task VM-291). */
const INSECURE = /server gave HTTP response to HTTPS client/i;

/** Unreachable, or reachable over plain HTTP only — which the daemon refuses unless it is in `insecure-registries`. */
const unreachable = (error: string): RegistryTestVerdict =>
  INSECURE.test(error) ? 'insecure_registry' : 'unreachable';

/** The step's message without the password and at most 2000 characters (the last lines matter most). */
function clean(out: string, password: string): string {
  const scrubbed = password ? out.split(password).join('***') : out;
  const text = scrubbed.trim() || 'failed without output';
  return text.length > 2000 ? text.slice(-2000) : text;
}

/** Runs the test; never throws for registry failures (they are the result). */
export async function runRegistryTest(
  input: RegistryTestInput,
  docker: RegistryDocker,
  now: () => number = Date.now,
): Promise<NodeRegistryTestResult> {
  const configDir = await mkdtemp(join(tmpdir(), 'vibem-registry-'));
  const steps: RegistryTestStepResult[] = [];
  const skip = (...names: RegistryTestStepResult['step'][]) =>
    names.forEach((step) => steps.push({ step, status: 'skipped', ms: null, error: null }));
  const timed = async (args: string[], extra: { stdin?: string; cwd?: string } = {}) => {
    const t = now();
    const r = await docker.run(args, { configDir, ...extra });
    return { ...r, ms: Math.max(0, now() - t) };
  };
  let verdict: RegistryTestVerdict = 'ok';
  try {
    const login = await timed(['login', '--username', input.username, '--password-stdin', input.registry], {
      stdin: `${input.password}\n`,
    });
    if (login.code !== 0) {
      const error = clean(login.out, input.password) + untrustedHint(login.out, input.registry);
      steps.push({ step: 'login', status: 'failed', ms: login.ms, error });
      skip('push', 'pull');
      return { verdict: UNREACHABLE.test(error) && !DENIED.test(error) ? unreachable(error) : 'login_failed', steps };
    }
    steps.push({ step: 'login', status: 'ok', ms: login.ms, error: null });

    // A 1-byte image built from scratch, tagged as the test image.
    const context = join(configDir, 'context');
    await writeFile(join(configDir, 'Dockerfile'), 'FROM scratch\nCOPY vibem-registry-test /\n');
    await mkdir(context, { recursive: true });
    await writeFile(join(context, 'vibem-registry-test'), 'x');
    const push = await (async () => {
      const build = await timed([
        'build',
        '--quiet',
        '--label',
        'vibem.registry-test=1',
        '-f',
        join(configDir, 'Dockerfile'),
        '-t',
        input.image,
        context,
      ]);
      if (build.code !== 0) return { ...build, out: `building the test image failed: ${build.out}` };
      const p = await timed(['push', input.image]);
      return { ...p, ms: p.ms + build.ms };
    })();
    if (push.code !== 0) {
      const error = clean(push.out, input.password);
      steps.push({ step: 'push', status: 'failed', ms: push.ms, error });
      skip('pull');
      verdict = DENIED.test(error) ? 'push_denied' : UNREACHABLE.test(error) ? unreachable(error) : 'failed';
      return { verdict, steps };
    }
    steps.push({ step: 'push', status: 'ok', ms: push.ms, error: null });

    // Drop the local copy so the pull really comes from the registry.
    await timed(['image', 'rm', '--force', input.image]);
    const pull = await timed(['pull', '--quiet', input.image]);
    if (pull.code !== 0) {
      const error = clean(pull.out, input.password);
      steps.push({ step: 'pull', status: 'failed', ms: pull.ms, error });
      return { verdict: UNREACHABLE.test(error) ? unreachable(error) : 'failed', steps };
    }
    steps.push({ step: 'pull', status: 'ok', ms: pull.ms, error: null });
    return { verdict, steps };
  } finally {
    await docker.run(['image', 'rm', '--force', input.image], { configDir }).catch(() => undefined);
    await docker.run(['logout', input.registry], { configDir }).catch(() => undefined);
    await rm(configDir, { recursive: true, force: true });
  }
}

/** {@link RegistryDocker} over the docker CLI (`DOCKER_CONFIG` = the throwaway dir), 2 minutes per call. */
export function dockerCliRegistry(bin = 'docker', timeoutMs = 120_000): RegistryDocker {
  return {
    run: (args, opts) =>
      new Promise((resolve) => {
        const child = spawn(bin, ['--config', opts.configDir, ...args], {
          stdio: ['pipe', 'pipe', 'pipe'],
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          signal: AbortSignal.timeout(timeoutMs),
          env: { ...process.env, DOCKER_CONFIG: opts.configDir },
        });
        let out = '';
        child.stdout.on('data', (c: Buffer) => (out = (out + c.toString()).slice(-8000)));
        child.stderr.on('data', (c: Buffer) => (out = (out + c.toString()).slice(-8000)));
        child.on('error', (err) =>
          resolve({ code: 1, out: (err as NodeJS.ErrnoException).code === 'ABORT_ERR' ? 'timed out' : String(err) }),
        );
        child.on('close', (code) => resolve({ code: code ?? 1, out }));
        child.stdin.end(opts.stdin ?? '');
      }),
  };
}
