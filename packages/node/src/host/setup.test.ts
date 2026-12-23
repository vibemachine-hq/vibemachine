// Host setup scripts (task VM-33): once per project and script hash, re-run on change or after a failure, one
// execution for concurrent runs, the run's spec with the script staged read-only.
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RuntimeSpec } from '@vibem/shared';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOST_SETUP_PATH, HostSetups, readRepoSetup, REPO_SETUP_PATH, ROOT_SETUP_PATH } from './setup.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vibem-host-setup-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const base: RuntimeSpec = {
  runId: '01RUN',
  argv: ['codex', 'exec'],
  env: { A: '1' },
  cwd: '/work',
  stdin: 'prompt',
  user: '998:998',
  mounts: [{ source: '/ws', target: '/ws', readonly: false }],
  files: { '/tmp/vibem-mcp.json': '{}' },
  labels: { 'vibem.run': '01RUN' },
};
const A = { script: 'echo hi\n', sha256: 'a'.repeat(64) };
const B = { script: 'echo bye\n', sha256: 'b'.repeat(64) };

describe('HostSetups', () => {
  it('runs a script once per hash with the run spec, again when it changes', async () => {
    const rt = new FakeRuntime();
    const s = new HostSetups(join(dir, 'setup'));
    rt.script({ output: ['installing', 'done'], exitCode: 0 });
    expect(await s.ensure('01P', A, rt, base)).toEqual({ ran: true, ok: true, exitCode: 0, tail: 'installing\ndone' });
    const spec = rt.started[0]!;
    expect(spec).toMatchObject({
      runId: '01RUN-setup',
      argv: ['/bin/sh', '-e', HOST_SETUP_PATH],
      files: { [HOST_SETUP_PATH]: 'echo hi\n' },
      user: '998:998',
      env: { A: '1' },
      cwd: '/work',
      mounts: base.mounts,
    });
    expect(spec).not.toHaveProperty('stdin');
    expect(await s.ensure('01P', A, rt, base)).toEqual({ ran: false, ok: true });
    expect(await s.done('01P')).toBe(A.sha256);
    // Another project runs its own; a changed script runs again.
    await s.ensure('01Q', A, rt, base);
    await s.ensure('01P', B, rt, base);
    expect(rt.started).toHaveLength(3);
  });

  it('a failure is not remembered: the next run tries again; output tail kept', async () => {
    const rt = new FakeRuntime();
    const s = new HostSetups(join(dir, 'setup'));
    rt.script({ output: ['E: Unable to locate package jqq'], exitCode: 100 });
    expect(await s.ensure('01P', A, rt, base)).toEqual({
      ran: true,
      ok: false,
      exitCode: 100,
      tail: 'E: Unable to locate package jqq',
    });
    expect(await s.done('01P')).toBeNull();
    expect((await s.ensure('01P', A, rt, base)).ok).toBe(true);
    expect(rt.started).toHaveLength(2);
  });

  it('concurrent runs of a project share one execution', async () => {
    const rt = new FakeRuntime();
    const s = new HostSetups(join(dir, 'setup'));
    const [a, b] = await Promise.all([s.ensure('01P', A, rt, base), s.ensure('01P', A, rt, base)]);
    expect(a).toEqual(b);
    expect(rt.started).toHaveLength(1);
  });
});

describe('HostSetups: stop and time limit (VM-2417)', () => {
  afterEach(() => vi.useRealTimers());
  const second: RuntimeSpec = { ...base, runId: '02RUN' };
  const setup = () => {
    const rt = new FakeRuntime();
    const s = new HostSetups(join(dir, 'setup'));
    const running = async () => (await rt.list()).filter((i) => i.state === 'running').map((i) => i.runId);
    const started = (n: number) => vi.waitFor(() => expect(rt.started).toHaveLength(n));
    /** Until `n` runs wait for the script that runs now. */
    const waiting = (n: number) =>
      vi.waitFor(() => {
        const { running: now } = s as unknown as { running: Map<string, { waiters: number }> };
        expect([...now.values()].map((x) => x.waiters)).toEqual([n]);
      });
    return { rt, s, running, started, waiting };
  };

  it('a stopped run gets its answer once the script is gone; the script is not remembered', async () => {
    const { rt, s, running, started } = setup();
    rt.script({ output: ['Continue? [y/n]'], hang: true });
    const stop = new AbortController();
    const a = s.ensure('01P', A, rt, base, 'config', { signal: stop.signal });
    await started(1);
    stop.abort();
    expect(await a).toMatchObject({ ran: true, ok: false, stopped: true, tail: 'Continue? [y/n]' });
    expect(await running()).toEqual([]);
    expect(await s.done('01P')).toBeNull();
    // Stopped before it began: nothing starts.
    expect(await s.ensure('01P', A, rt, base, 'config', { signal: stop.signal })).toMatchObject({ stopped: true });
    expect(rt.started).toHaveLength(1);
  });

  it('a script that ends with 0 on the interrupt does not count as done', async () => {
    const { rt, s, started } = setup();
    rt.script({ hang: true });
    const start = rt.start.bind(rt);
    rt.start = async (spec) => {
      const handle = await start(spec);
      return { ...handle, stop: () => (rt.exit(0), handle.wait()) };
    };
    const stop = new AbortController();
    const a = s.ensure('01P', A, rt, base, 'config', { signal: stop.signal });
    await started(1);
    stop.abort();
    expect(await a).toMatchObject({ ok: false, stopped: true });
    expect(await s.done('01P')).toBeNull();
  });

  it('a run that only waits leaves at once; the script goes on for the other one', async () => {
    const { rt, s, running, started, waiting } = setup();
    rt.script({ hang: true });
    const a = s.ensure('01P', A, rt, base);
    await started(1);
    const stop = new AbortController();
    const b = s.ensure('01P', A, rt, second, 'config', { signal: stop.signal });
    await waiting(2);
    stop.abort();
    expect(await b).toEqual({ ran: false, ok: false, stopped: true });
    expect(await running()).toEqual(['01RUN-setup']);
    rt.exit(0);
    expect(await a).toMatchObject({ ran: true, ok: true });
  });

  it("the starter's stop ends its script, the waiting run starts it again; a root setup just goes on", async () => {
    for (const kind of ['config', 'root'] as const) {
      const { rt, s, started, waiting } = setup();
      rt.script({ hang: true });
      const stop = new AbortController();
      const a = s.ensure('01P', A, rt, base, kind, { signal: stop.signal });
      await started(1);
      const b = s.ensure('01P', A, rt, second, kind);
      await waiting(2);
      stop.abort();
      expect(await a).toMatchObject({ ran: kind === 'config', stopped: true });
      if (kind === 'root') rt.exit(0);
      expect(await b).toMatchObject({ ran: true, ok: true });
      expect(rt.started.map((x) => x.runId)).toEqual(
        kind === 'root' ? ['01RUN-root-setup'] : ['01RUN-setup', '02RUN-setup'],
      );
    }
  });

  it('runs stopped in the same moment leave no script behind', async () => {
    const { rt, s, running, started, waiting } = setup();
    rt.script({ hang: true });
    const stop = new AbortController();
    const a = s.ensure('01P', A, rt, base, 'root', { signal: stop.signal });
    await started(1);
    const b = s.ensure('01P', A, rt, second, 'root', { signal: stop.signal });
    await waiting(2);
    stop.abort();
    expect(await a).toMatchObject({ stopped: true });
    expect(await b).toMatchObject({ stopped: true });
    expect(await running()).toEqual([]);
    expect(rt.started).toHaveLength(1);
  });

  it('after its time limit the script is stopped and counts as failed for every run that waits', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { rt, s, running, started, waiting } = setup();
    rt.script({ output: ['downloading'], hang: true });
    const a = s.ensure('01P', A, rt, base, 'config', { limitMs: 90 * 60_000 });
    await started(1);
    const b = s.ensure('01P', A, rt, second);
    await waiting(2);
    vi.advanceTimersByTime(90 * 60_000);
    const failed = { ran: true, ok: false, tail: 'downloading\nstopped: not finished after 90 min' };
    expect(await a).toMatchObject(failed);
    expect(await b).toMatchObject(failed);
    expect(await running()).toEqual([]);
    expect(rt.started).toHaveLength(1);
    expect(await s.done('01P')).toBeNull();
  });
});

// Repo setup.sh and the owner's root setup (task VM-35, decision 66).
describe('HostSetups kinds', () => {
  it('repo: the run spec as the run user, remembered per project and run user kind', async () => {
    const rt = new FakeRuntime();
    const s = new HostSetups(join(dir, 'setup'));
    await s.ensure('01P', A, rt, base, 'repo');
    expect(rt.started[0]).toMatchObject({
      runId: '01RUN-repo-setup',
      argv: ['/bin/sh', '-e', REPO_SETUP_PATH],
      files: { [REPO_SETUP_PATH]: 'echo hi\n' },
      user: '998:998',
      mounts: base.mounts,
    });
    // Separate from the config script; the same version runs again for a root run (it may do more as root).
    expect(await s.ensure('01P', A, rt, base, 'repo')).toEqual({ ran: false, ok: true });
    expect(await s.ensure('01P', A, rt, base, 'config')).toMatchObject({ ran: true });
    expect(await s.ensure('01P', A, rt, { ...base, user: '0:0' }, 'repo')).toMatchObject({ ran: true });
    expect(rt.started[2]!.user).toBe('0:0');
    expect(await s.done('01P', 'repo', { user: '998:998' })).toBe(A.sha256);
    expect(rt.started).toHaveLength(3);
  });

  it('root: as root in /, without the run mounts, secrets or files; once per node and hash for every project', async () => {
    const rt = new FakeRuntime();
    const s = new HostSetups(join(dir, 'setup'));
    const withSecrets: RuntimeSpec = { ...base, secretEnv: { TOKEN: 'secret' } };
    expect(await s.ensure('01P', A, rt, withSecrets, 'root')).toMatchObject({ ran: true, ok: true });
    const spec = rt.started[0]!;
    expect(spec).toMatchObject({
      runId: '01RUN-root-setup',
      argv: ['/bin/sh', '-e', ROOT_SETUP_PATH],
      files: { [ROOT_SETUP_PATH]: 'echo hi\n' },
      user: '0:0',
      cwd: '/',
      mounts: [],
    });
    expect(spec).not.toHaveProperty('secretEnv');
    expect(spec).not.toHaveProperty('stdin');
    // Another project with the same text: already done on this node; a new version runs.
    expect(await s.ensure('01Q', A, rt, base, 'root')).toEqual({ ran: false, ok: true });
    expect(await s.done('01Q', 'root', { sha256: A.sha256 })).toBe(A.sha256);
    expect(await s.ensure('01P', B, rt, base, 'root')).toMatchObject({ ran: true });
    expect(rt.started).toHaveLength(2);
  });
});

describe('readRepoSetup (VM-35)', () => {
  it('reads a regular file inside the workspace; ignores symlinks, files outside, oversized ones and none', async () => {
    const ws = join(dir, 'ws');
    await mkdir(join(ws, '.vibemachine'), { recursive: true });
    expect(await readRepoSetup(ws)).toBeNull();
    await writeFile(join(ws, '.vibemachine', 'setup.sh'), 'echo hi\n');
    expect(await readRepoSetup(ws)).toBe('echo hi\n');
    // A symlink to a file the run user cannot read (the node reads as root) is never staged.
    await writeFile(join(dir, 'secret'), 'root:$6$hash\n');
    await rm(join(ws, '.vibemachine', 'setup.sh'));
    await symlink(join(dir, 'secret'), join(ws, '.vibemachine', 'setup.sh'));
    expect(await readRepoSetup(ws)).toBeNull();
    // Nor through a symlinked .vibemachine directory.
    await rm(join(ws, '.vibemachine'), { recursive: true });
    await mkdir(join(dir, 'outside'));
    await writeFile(join(dir, 'outside', 'setup.sh'), 'echo outside\n');
    await symlink(join(dir, 'outside'), join(ws, '.vibemachine'));
    expect(await readRepoSetup(ws)).toBeNull();
    await rm(join(ws, '.vibemachine'));
    await mkdir(join(ws, '.vibemachine'));
    await writeFile(join(ws, '.vibemachine', 'setup.sh'), 'x'.repeat(20_001));
    expect(await readRepoSetup(ws)).toBeNull();
  });
});
