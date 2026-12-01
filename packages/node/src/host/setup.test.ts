// Host setup scripts (task VM-33): once per project and script hash, re-run on change or after a failure, one
// execution for concurrent runs, the run's spec with the script staged read-only.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RuntimeSpec } from '@vibem/shared';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HOST_SETUP_PATH, HostSetups } from './setup.js';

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
