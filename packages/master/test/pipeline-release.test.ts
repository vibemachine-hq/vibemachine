/**
 * The release pipelines (tasks VM-1361, VM-1388: docs/pipelines/release.yaml and nightly-promote.yaml) through the
 * app on the fake git provider. nightly-promote: saves as shipped (schedule + manual, no approval); merges develop
 * into main only once develop's head passed the `Nightly gate` check, letting the host fast-forward; a red, missing
 * or running gate and a develop that moved since the check leave main alone. release: tags main v<version> (no
 * merge) once CI of main is green; a version tagged before and a red main are refused before the tag. The same flow
 * against a real Gitea is in gitea.it.test.ts.
 */
import type { MergeBranchInput } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeGitProvider } from '../src/git/fake.js';
import { PROMOTE_YAML, releaseMaster, stepStatus as status, type ReleaseMaster } from './release-pipeline.js';

const DEV = 'd'.repeat(40);
const MAIN = 'a'.repeat(40);

let m: ReleaseMaster;
let git: FakeGitProvider;

beforeEach(async () => {
  git = new FakeGitProvider('acme');
  git.repos.set('vibemachine', { name: 'vibemachine' } as never);
  git.heads.set('vibemachine:develop', DEV);
  git.heads.set('vibemachine:main', MAIN);
  git.files.set('vibemachine', new Map([['package.json', '{\n  "name": "vibemachine",\n  "version": "0.5.1"\n}\n']]));
  git.checks.set(`vibemachine:${MAIN}`, [{ name: 'CI', state: 'success', url: null, description: '' }]);
  git.checks.set(`vibemachine:${DEV}`, [{ name: 'Nightly gate', state: 'success', url: null, description: '' }]);
  // A fast-forward moves main to develop's head (the fake keeps no history of its own).
  const merge = git.mergeBranch.bind(git);
  git.mergeBranch = async (input: MergeBranchInput) => {
    const r = await merge(input);
    if (r.status !== 'merged') return r;
    const head = git.heads.get(`vibemachine:${input.head}`)!;
    git.heads.set(`vibemachine:${input.base}`, head);
    return { status: 'fast_forward', sha: head };
  };
  m = await releaseMaster({ git, repo: 'vibemachine' });
});
afterEach(async () => {
  await m.close();
});

describe('nightly-promote pipeline (VM-1388)', () => {
  it('saves as shipped (schedule and manual, no approval); its dry-run finds the gate green', async () => {
    const id = await m.addRelease(PROMOTE_YAML);
    const created = await m.call('GET', `/pipelines/${id}`, m.owner);
    expect(created.body).toMatchObject({
      name: 'nightly-promote',
      approval: false,
      triggers: [{ type: 'schedule', cron: '0 7 * * *' }, { type: 'manual' }],
    });
    const plan = await m.call('POST', `/pipelines/${id}/test`, m.owner, {});
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const steps = plan.body.steps as { name: string; checks: { check: string; status: string; detail: string }[] }[];
    expect(steps.map((s) => s.name)).toEqual(['gate', 'promote']);
    const check = (name: string) => steps.find((s) => s.name === name)!.checks.find((c) => c.check === 'git')!;
    expect(check('gate')).toMatchObject({ status: 'ok', detail: expect.stringContaining('1 checks green') });
    expect(check('promote').detail).toContain('fast-forward where possible');
    expect(plan.body.ok, JSON.stringify(plan.body)).toBe(true);
  });

  it('promotes the tested develop head into main; a red or missing gate leaves main alone', async () => {
    const id = await m.addRelease(PROMOTE_YAML);
    const run = await m.promote(id);
    expect(run.status, JSON.stringify(run.steps)).toBe('succeeded');
    expect(git.merges).toEqual([
      {
        repo: 'vibemachine',
        head: 'develop',
        base: 'main',
        title: 'Merge nightly-tested develop into main',
        noFastForward: false,
      },
    ]);
    expect(git.heads.get('vibemachine:main')).toBe(DEV);

    // The next develop head: other checks do not count, a red gate stops, no gate at all stops.
    const next = 'b'.repeat(40);
    git.heads.set('vibemachine:develop', next);
    git.checks.set(`vibemachine:${next}`, [
      { name: 'CI', state: 'success', url: null, description: '' },
      { name: 'Nightly gate', state: 'failure', url: null, description: '' },
    ]);
    const red = await m.promote(id);
    expect(status(red)).toMatchObject({ gate: 'failed' });
    expect(red.steps.find((s) => s.name === 'gate')!.error).toBe(
      `CI of develop (${next.slice(0, 12)}) is not green: failing: Nightly gate`,
    );
    git.checks.set(`vibemachine:${next}`, [{ name: 'CI', state: 'success', url: null, description: '' }]);
    const none = await m.promote(id);
    expect(none.steps.find((s) => s.name === 'gate')!.error).toContain('no check named Nightly gate');
    expect(git.merges).toHaveLength(1);
    expect(git.heads.get('vibemachine:main')).toBe(DEV);
  });

  it('merges exactly the checked commit: a develop that moved after the check merges nothing', async () => {
    const id = await m.addRelease(PROMOTE_YAML);
    // develop moves between the check and the merge (a run merging into develop meanwhile).
    const check = git.commitChecks.bind(git);
    git.commitChecks = async (repo: string, ref: string) => {
      const r = await check(repo, ref);
      git.heads.set('vibemachine:develop', 'c'.repeat(40));
      return r;
    };
    const run = await m.promote(id);
    expect(run.status).toBe('failed');
    expect(status(run)).toMatchObject({ gate: 'succeeded', promote: 'failed' });
    expect(run.steps.find((s) => s.name === 'promote')!.error).toBe(
      `develop is cccccccccccc now, not the expected ${DEV.slice(0, 12)}: nothing merged`,
    );
    expect(git.merges).toEqual([]);
  });
});

describe('release pipeline (VM-1361, VM-1388)', () => {
  it('saves as shipped (manual, approval on); its dry-run reads the version of main and finds the tag free', async () => {
    const id = await m.addRelease();
    const created = await m.call('GET', `/pipelines/${id}`, m.owner);
    expect(created.body).toMatchObject({ name: 'release', approval: true, triggers: [{ type: 'manual' }] });
    const plan = await m.call('POST', `/pipelines/${id}/test`, m.owner, {});
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const steps = plan.body.steps as { name: string; checks: { check: string; status: string; detail: string }[] }[];
    expect(steps.map((s) => s.name)).toEqual(['version', 'new-version', 'main-green', 'tag']);
    const check = (name: string) => steps.find((s) => s.name === name)!.checks.find((c) => c.check === 'git')!;
    expect(check('version')).toMatchObject({ status: 'ok', detail: expect.stringContaining('of main') });
    expect(check('main-green')).toMatchObject({ status: 'ok', detail: expect.stringContaining('1 checks green') });
    expect(plan.body.ok, JSON.stringify(plan.body)).toBe(true);
  });

  it('tags the green main commit without merging; the same version again is refused', async () => {
    const id = await m.addRelease();
    const first = await m.release(id);
    expect(first.status, JSON.stringify(first.steps)).toBe('succeeded');
    expect(git.merges).toEqual([]);
    expect(git.tagged).toEqual([{ repo: 'vibemachine', name: 'v0.5.1', ref: MAIN, message: 'VibeMachine v0.5.1' }]);
    expect(git.tags.get('vibemachine:v0.5.1')).toBe(MAIN);
    expect(first.logs.version).toContain('package.json version of main in workspace on repo-host: 0.5.1');

    // main moves on without a version bump: refused before the tag.
    git.heads.set('vibemachine:main', 'f'.repeat(40));
    const second = await m.release(id);
    expect(second.status).toBe('failed');
    expect(status(second)).toMatchObject({ version: 'succeeded', 'new-version': 'failed' });
    expect(second.steps.find((s) => s.name === 'new-version')!.error).toBe(
      `tag v0.5.1 exists already (at ${MAIN.slice(0, 12)}) in workspace`,
    );
    expect(git.tagged).toHaveLength(1);
  });

  it('a red CI of main stops the release before the tag', async () => {
    git.checks.set(`vibemachine:${MAIN}`, [
      { name: 'CI', state: 'failure', url: null, description: 'exit 1' },
      { name: 'Images', state: 'pending', url: null, description: '' },
    ]);
    const id = await m.addRelease();
    const run = await m.release(id);
    expect(run.status).toBe('failed');
    expect(status(run)).toMatchObject({ version: 'succeeded', 'new-version': 'succeeded', 'main-green': 'failed' });
    expect(run.steps.find((s) => s.name === 'main-green')!.error).toBe(
      `CI of main (${MAIN.slice(0, 12)}) is not green: failing: CI; still running: Images`,
    );
    expect(git.tagged).toEqual([]);
  });
});
