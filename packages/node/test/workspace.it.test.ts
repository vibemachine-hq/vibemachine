// Real Docker check of a prepared session in the run image (tasks 206, 207):
//   VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/workspace.it.test.ts
// Needs vibemachine-run:dev (scripts/run-image-smoke.sh builds it). The container is started like the runtime will
// (task 42): as PreparedWorkspace.user with PreparedWorkspace.mounts; memory-capped, labelled and removed.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DockerRuntime } from '../src/docker/runtime.js';
import { WorkspaceManager, type WorkspaceRepo } from '../src/workspace.js';

const enabled = process.env.VIBEM_IT_DOCKER === '1';
const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
const rt = new DockerRuntime({ defaultLimits: { memoryMb: 512, cpus: 1, pids: 256 } });
let tmp: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();

function bareRemote(name: string): string {
  const bare = join(tmp, `${name}.git`);
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', bare]);
  const seed = join(tmp, `${name}-seed`);
  execFileSync('git', ['init', '--quiet', '-b', 'main', seed]);
  execFileSync('sh', ['-c', 'echo hi > "$1/README.md"', 'sh', seed]);
  git(seed, 'add', '-A');
  git(seed, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'seed');
  git(seed, 'push', '--quiet', bare, 'main');
  return bare;
}

beforeAll(async () => {
  if (enabled) tmp = await mkdtemp(join(tmpdir(), 'vibem-ws-it-'));
});
afterAll(async () => {
  if (!enabled) return;
  const ids = execFileSync('docker', ['ps', '-aq', '--filter', `label=vibem.it=${tag}`], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  if (ids.length) execFileSync('docker', ['rm', '-f', ...ids]);
  await rm(tmp, { recursive: true, force: true });
});

describe.skipIf(!enabled)('session repos in the run image (tasks 206, 207)', () => {
  it('the run edits, adds and commits as the node uid; a denied push is readable; the mirror is read-only', async () => {
    const origin = bareRemote('origin');
    const repo: WorkspaceRepo = {
      name: 'workspace',
      role: 'workspace',
      remote: origin,
      path: '.',
      default_branch: 'main',
      merge_to: 'main',
      readonly: false,
      push_allow: [],
      push_deny: [],
    };
    const wm = new WorkspaceManager(join(tmp, 'nodes'), undefined, { protocols: ['file'] });
    const p = await wm.prepare({ projectSlug: 'demo', sessionId: 'RUNA', branch: 'vibem/run-RUNA', repos: [repo] });
    const mirror = p.mounts[2]!.target;
    const script = [
      'set -u',
      'echo "user=$(id -un) uid=$(id -u) home=$HOME"',
      'touch "$HOME/.probe" && echo "home writable"',
      'echo y > b.txt && git add b.txt && git commit -qm "run work" && echo "committed"',
      `echo x > ${mirror}/hooks/pre-push 2>/dev/null && echo "mirror writable" || echo "mirror read-only"`,
      'git push origin HEAD; echo "push exit=$?"',
    ].join('\n');
    const h = await rt.start({
      runId: `01WSIT${tag}`,
      image: 'vibemachine-run:dev',
      argv: ['bash', '-c', script],
      env: p.env,
      cwd: p.dir,
      user: p.user,
      mounts: p.mounts,
      labels: { 'vibem.it': tag },
    });
    const out: string[] = [];
    for await (const l of h.output()) out.push(l);
    const text = out.join('\n');
    expect((await h.wait()).exitCode, text).toBe(0);
    expect(text).toContain(`uid=${process.getuid!()}`);
    expect(text).toContain('user=vibem-run');
    expect(text).toContain('home writable');
    expect(text).toContain('committed');
    expect(text).toContain('mirror read-only');
    expect(text).toContain("vibem: pushing 'workspace' is not allowed in this run");
    expect(text).toMatch(/push exit=(?!0)\d+/);
    // The node pushes the run's commit after the run.
    await wm.push('demo', 'RUNA', repo, 'vibem/run-RUNA');
    expect(git(origin, 'log', '--format=%s', '-1', 'vibem/run-RUNA')).toBe('run work');
    await wm.release('demo', 'RUNA', [repo], { branch: 'vibem/run-RUNA' });
  }, 120_000);
});
