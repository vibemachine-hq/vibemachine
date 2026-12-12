// Test-only replay mode of a node (task VM-266) and its scripted variant (task VM-1546).
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  fakeRunMode,
  ReplayRuntime,
  replayTools,
  replayWorkspace,
  scriptedRuntime,
  scriptedScenario,
  scriptedTools,
} from './test-runtime.js';

const spec = { runId: 'R1', argv: ['codex', 'exec'], env: {}, cwd: '/w', labels: { 'vibem.run': 'R1' } };
const collect = async (h: { output(): AsyncIterable<string> }) => {
  const out: string[] = [];
  for await (const l of h.output()) out.push(l);
  return out;
};

describe('replay mode (VM-266)', () => {
  it('is off without the variable and refused without VIBEM_TESTING=1', () => {
    expect(fakeRunMode({})).toBeNull();
    const refused = fakeRunMode({ VIBEM_TEST_FAKE_RUNTIME: '/f.jsonl' });
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toMatch(/refused without VIBEM_TESTING=1/);
    expect(
      fakeRunMode({ VIBEM_TEST_FAKE_RUNTIME: '/f.jsonl', VIBEM_TESTING: '1', VIBEM_TEST_FAKE_RUNTIME_DELAY_MS: '250' }),
    ).toEqual({ file: '/f.jsonl', delayMs: 250 });
  });

  it('scripted: refused without VIBEM_TESTING=1; the scenario follows the run mode unless overridden', () => {
    expect(fakeRunMode({ VIBEM_TEST_FAKE_RUNTIME: 'scripted' })).toBeInstanceOf(Error);
    expect(fakeRunMode({ VIBEM_TEST_FAKE_RUNTIME: ' scripted ', VIBEM_TESTING: '1' })).toEqual({ scripted: true });
    expect(scriptedScenario('dev', {})).toBe('replay-dev');
    expect(scriptedScenario('test', {})).toBe('replay-test');
    expect(scriptedScenario('merge', {})).toBe('happy');
    expect(scriptedScenario('merge', { VIBEM_TEST_SCRIPTED_MERGE: 'loop-merge' })).toBe('loop-merge');
    expect(scriptedScenario('dev', { VIBEM_TEST_SCRIPTED_DEV: '/x/own.yaml' })).toBe('/x/own.yaml');
  });

  it('a session prints the transcript and exits 0; it is listed while it runs; stop ends it early', async () => {
    const rt = new ReplayRuntime({ transcript: '{"a":1}\n\n{"b":2}\n', delayMs: 0 });
    const h = await rt.start(spec);
    expect(await collect(h)).toEqual(['{"a":1}', '{"b":2}']);
    expect(await h.wait()).toEqual({ exitCode: 0, killed: false });
    expect(rt.started.map((s) => s.runId)).toEqual(['R1']);

    const slow = new ReplayRuntime({ transcript: '{"a":1}', delayMs: 60_000 });
    const held = await slow.start(spec);
    expect((await slow.list()).map((i) => i.runId)).toEqual(['R1']);
    expect(await held.stop(10)).toEqual({ exitCode: 130, killed: true, signal: 'SIGINT' });
    expect(await collect(held)).toEqual([]);
    expect(await slow.list()).toEqual([]);
  });

  it('sessions on disk outlive the runtime: a new one lists and adopts them, lines after the consumed ones (VM-1661)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vibem-replay-'));
    try {
      let now = 1_000;
      const mode = { transcript: 'l1\nl2\nl3\n', delayMs: 100, lineMs: 50 };
      expect(
        fakeRunMode({ VIBEM_TEST_FAKE_RUNTIME: '/f', VIBEM_TESTING: '1', VIBEM_TEST_FAKE_RUNTIME_LINE_MS: '50' }),
      ).toEqual({ file: '/f', delayMs: 0, lineMs: 50 });
      const first = new ReplayRuntime(mode, root, () => now);
      const h = await first.start({ ...spec, runId: '01R1' });
      expect(h.id).toBe('replay-01R1');
      // The node process dies; a new one finds the session, due lines by the clock.
      const second = new ReplayRuntime(mode, root, () => now);
      expect((await second.list()).map((i) => [i.id, i.runId, i.state])).toEqual([['replay-01R1', '01R1', 'running']]);
      const adopted = await second.adopt!('replay-01R1', { skipLines: 1 });
      expect(adopted.running).toBe(true);
      now = 1_200; // all lines due (100 + 2 × 50)
      expect(await collect(adopted)).toEqual(['l2', 'l3']);
      expect(await adopted.wait()).toEqual({ exitCode: 0, killed: false });
      expect(await second.list()).toEqual([]);
      await expect(new ReplayRuntime(mode, root).adopt!('replay-01R1')).rejects.toThrow(/no replay session/);
      // Without a state dir the sessions end with the process: nothing to re-adopt (like host runs).
      expect(new ReplayRuntime(mode).adopt).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('an empty workspace and a version-stamp "install"', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vibem-replay-'));
    try {
      const ws = await replayWorkspace(root).prepare({ sessionId: 'S1' });
      expect(ws).toMatchObject({ sessionId: 'S1', repos: [], mounts: [] });
      expect((await stat(ws.dir)).isDirectory()).toBe(true);
      expect((await replayWorkspace(root).prepare({ sessionId: 'S2', asRoot: true })).user).toBe('0:0');
      await replayTools.installer.install('@openai/codex', '0.0.0-replay', join(root, 'tool'));
      expect(await replayTools.installer.smoke(join(root, 'tool'), 'codex')).toBe('replay 0.0.0-replay\n');
      expect(await replayTools.registry.latest('x')).toBe('0.0.0-replay');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('scripted: a dev session commits, pushes and sends its task to review; a test session verifies it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'vibem-scripted-'));
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'init.defaultBranch=main', ...args], { cwd, env: { ...process.env, ...gitEnv } })
        .toString()
        .trim();
    const gitEnv = {
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    };
    try {
      await writeFile(join(root, 'gitconfig'), '[user]\n\tname = t\n\temail = t@example.com\n');
      // The provider CLI as the node installs it in this mode (tool version `mock`), smoke-tested like a real one.
      const tool = join(root, 'tools', 'codex', 'mock');
      await scriptedTools.installer.install(
        '@openai/codex',
        await scriptedTools.registry.latest('@openai/codex'),
        tool,
      );
      expect(await scriptedTools.installer.smoke(tool, 'codex')).toMatch(/^0\.0\.0-mock \(.*mock.*\)$/);
      // A stand-in `vibem` (the run's CLI mount) that answers `next` and logs every call.
      const cli = join(root, 'cli');
      await mkdir(join(cli, 'bin'), { recursive: true });
      await writeFile(
        join(cli, 'bin', 'vibem'),
        `#!/bin/sh\necho "$*" >> "${join(root, 'vibem.log')}"\n` +
          `[ "$1" = next ] && echo '{"task":{"key":"T-1"}}'\nexit 0\n`,
      );
      await chmod(join(cli, 'bin', 'vibem'), 0o755);
      // The session workspace: a clone of the project's remote on the run branch.
      const remote = join(root, 'remote.git');
      const ws = join(root, 'ws');
      git(root, 'init', '-q', '--bare', remote);
      git(root, 'clone', '-q', remote, ws);
      await writeFile(join(ws, 'README.md'), 'x\n');
      git(ws, 'add', '-A');
      git(ws, 'commit', '-q', '-m', 'init');
      git(ws, 'push', '-q', 'origin', 'HEAD:main');
      git(ws, 'checkout', '-q', '-b', 'vibem/run-R1');

      const rt = scriptedRuntime(join(root, 'node'), {});
      expect(rt.name).toBe('scripted');
      const h = await rt.start({
        runId: 'R1',
        argv: ['/vibem/tools/codex/bin/codex', 'exec', '--json', '--skip-git-repo-check', '-'],
        stdin: 'Work on your task.',
        env: { ...gitEnv, PATH: `/vibem/cli/bin:${process.env.PATH ?? ''}`, VIBEM_RUN_ID: 'R1' },
        cwd: ws,
        mounts: [
          { source: tool, target: '/vibem/tools/codex', readonly: true },
          { source: cli, target: '/vibem/cli', readonly: true },
          { source: ws, target: ws, readonly: false },
        ],
        labels: { 'vibem.run': 'R1', 'vibem.mode': 'dev' },
      });
      const out = await collect(h);
      expect({ exit: await h.wait(), out }).toEqual({ exit: { exitCode: 0, killed: false }, out: expect.anything() });
      expect(out.some((l) => l.includes('turn.completed'))).toBe(true);
      // Committed on the run branch and pushed to the remote; the task went to review.
      expect(await readFile(join(ws, '.vibem-replay', 'R1.md'), 'utf8')).toMatch(/T-1 in run R1/);
      expect(git(remote, 'log', '-1', '--format=%s', 'vibem/run-R1')).toBe('test: scripted replay change (T-1)');
      const calls = (await readFile(join(root, 'vibem.log'), 'utf8')).trim().split('\n');
      expect(calls).toContain('task review T-1 -m Scripted replay change pushed.');
      expect(calls.some((c) => c.startsWith('handoff T-1 '))).toBe(true);
      expect(calls.some((c) => c.startsWith('summary '))).toBe(true);

      // A test session in the same (merged) workspace verifies the task.
      const t = await rt.start({
        runId: 'R2',
        argv: ['/vibem/tools/codex/bin/codex', 'exec', '--json', '--skip-git-repo-check', '-'],
        stdin: 'Test the task in review.',
        env: { ...gitEnv, PATH: `/vibem/cli/bin:${process.env.PATH ?? ''}`, VIBEM_RUN_ID: 'R2' },
        cwd: ws,
        mounts: [
          { source: tool, target: '/vibem/tools/codex', readonly: true },
          { source: cli, target: '/vibem/cli', readonly: true },
        ],
        labels: { 'vibem.run': 'R2', 'vibem.mode': 'test' },
      });
      const tested = await collect(t);
      expect({ exit: await t.wait(), tested }).toEqual({
        exit: { exitCode: 0, killed: false },
        tested: expect.anything(),
      });
      expect(await readFile(join(root, 'vibem.log'), 'utf8')).toContain(
        'task verify T-1 -m Scripted replay: the merged change is in the workspace.',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
