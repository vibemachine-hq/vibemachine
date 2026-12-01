// Host setup scripts (task VM-33): once per project and script hash, re-run on change or after a failure, one
// execution for concurrent runs, the run's spec with the script staged read-only.
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RuntimeSpec } from '@vibem/shared';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
