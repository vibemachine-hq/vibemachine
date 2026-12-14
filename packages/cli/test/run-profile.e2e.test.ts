// CLI e2e (VM-1910): run profiles of tasks and lanes against a real test master — `vibem task add|set` and
// `vibem lane open|set` with --account, --model (lanes: --run-model), --effort, --allow-fallback/--no-allow-fallback;
// `none` clears one field, all cleared = no profile; `task show` / `lane show` print it; master validation errors
// reach the user.
import type { LaneView, Project, Task } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
let project: Project;
beforeAll(async () => {
  m = await startTestMaster();
  m.db.repos.accounts.create({ name: 'claude-max', provider: 'claude', kind: 'subscription' } as never);
  m.db.repos.accounts.create({ name: 'codex-pro', provider: 'codex', kind: 'subscription' } as never);
  const res = await vibem(['project', 'new', 'Profiles', '--json']);
  expect(res.code, res.err).toBe(0);
  project = JSON.parse(res.out) as Project;
  m.db.repos.projects.update(project.id, {
    config_overrides: { workflow: { mode: 'parallel', max_dev_runs: 3 } },
  } as never);
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, VIBEM_PROJECT: 'profiles' } });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}
async function json<T>(argv: string[]): Promise<T> {
  const res = await vibem([...argv, '--json']);
  expect(res.code, res.err).toBe(0);
  return JSON.parse(res.out) as T;
}

describe('vibem task add|set run profile (VM-1910)', () => {
  it('sets, edits field by field, clears with none and shows it', async () => {
    const t = await json<Task>([
      'task',
      'add',
      'Profiled',
      '--account',
      'claude-max',
      '--model',
      'claude-opus-5-5',
      '--effort',
      'high',
    ]);
    expect(t.run_profile).toEqual({
      account: 'claude-max',
      model: 'claude-opus-5-5',
      effort: 'high',
      allow_fallback: false,
    });
    const show = await vibem(['task', 'show', t.key]);
    expect(show.out).toMatch(/^run profile: +account claude-max · model claude-opus-5-5 · effort high · no fallback$/m);

    // One flag edits one field; the rest is kept.
    const fallback = await json<Task>(['task', 'set', t.key, '--effort', 'max', '--allow-fallback']);
    expect(fallback.run_profile).toEqual({
      account: 'claude-max',
      model: 'claude-opus-5-5',
      effort: 'max',
      allow_fallback: true,
    });
    const noModel = await json<Task>(['task', 'set', t.key, '--model', 'none', '--no-allow-fallback']);
    expect(noModel.run_profile).toEqual({ account: 'claude-max', effort: 'max', allow_fallback: false });
    const cleared = await json<Task>(['task', 'set', t.key, '--account', 'none', '--effort', 'none']);
    expect(cleared.run_profile).toBeNull();
    expect((await vibem(['task', 'show', t.key])).out).not.toContain('run profile');

    // A new task with only cleared fields has none; provider:<p> picks any account of it.
    expect((await json<Task>(['task', 'add', 'Plain', '--effort', 'none'])).run_profile).toBeNull();
    const any = await json<Task>(['task', 'add', 'Any codex', '--account', 'provider:codex', '--effort', 'ultra']);
    expect(any.run_profile).toEqual({ account: 'provider:codex', effort: 'ultra', allow_fallback: false });
  });

  it('reports master validation errors and usage errors', async () => {
    const t = await json<Task>(['task', 'add', 'Checked']);
    const unknown = await vibem(['task', 'set', t.key, '--account', 'nobody']);
    expect(unknown.code).not.toBe(0);
    expect(unknown.err).toMatch(/no account named nobody/);
    const mismatch = await vibem(['task', 'add', 'Mismatch', '--account', 'codex-pro', '--model', 'opus']);
    expect(mismatch.code).not.toBe(0);
    expect(mismatch.err).toMatch(/opus is a Claude model; codex-pro runs Codex/);
    const effort = await vibem(['task', 'set', t.key, '--account', 'claude-max', '--effort', 'ultra']);
    expect(effort.err).toMatch(/Claude does not accept effort ultra/);
    const provider = await vibem(['task', 'set', t.key, '--account', 'provider:gemini']);
    expect(provider.code).not.toBe(0);
    expect(provider.err).toMatch(/run_profile\.account/);
    const both = await vibem(['task', 'set', t.key, '--allow-fallback', '--no-allow-fallback']);
    expect(both.code).not.toBe(0);
    expect(both.err).toMatch(/--allow-fallback or --no-allow-fallback/);
    expect((await json<Task>(['task', 'show', t.key])).run_profile).toBeNull();
  });
});

describe('vibem lane open|set run profile (VM-1910)', () => {
  it('--run-model is the profile model, --model stays the lane preference; none clears', async () => {
    const t = await json<Task>(['task', 'add', 'Lane work']);
    const lane = await json<LaneView>([
      'lane',
      'open',
      'Docs',
      '--task',
      t.key,
      '--path',
      'docs/**',
      '--why',
      'documentation only, no code shared with other lanes',
      '--account',
      'provider:claude',
      '--run-model',
      'claude-opus-5-5',
      '--model',
      'sonnet',
    ]);
    expect(lane.model).toBe('sonnet');
    expect(lane.run_profile).toEqual({ account: 'provider:claude', model: 'claude-opus-5-5', allow_fallback: false });
    const show = await vibem(['lane', 'show', lane.key]);
    expect(show.out).toMatch(/^run profile: +account provider:claude · model claude-opus-5-5 · no fallback$/m);

    const set = await json<LaneView>(['lane', 'set', lane.key, '--effort', 'low', '--run-model', 'none']);
    expect(set.run_profile).toEqual({ account: 'provider:claude', effort: 'low', allow_fallback: false });
    expect(set.model).toBe('sonnet');
    const bad = await vibem(['lane', 'set', lane.key, '--account', 'codex-pro', '--run-model', 'sonnet']);
    expect(bad.code).not.toBe(0);
    expect(bad.err).toMatch(/sonnet is a Claude model; codex-pro runs Codex/);
    const cleared = await json<LaneView>(['lane', 'set', lane.key, '--account', 'none', '--effort', 'none']);
    expect(cleared.run_profile).toBeNull();
    expect((await vibem(['lane', 'show', lane.key])).out).not.toContain('run profile');
  });
});
