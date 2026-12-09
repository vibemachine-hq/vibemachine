/**
 * The release pipeline (task VM-1361, docs/pipelines/release.yaml) through the app on the fake git provider: the
 * definition as shipped saves and its dry-run passes; a run waits for the owner's card, reads package.json's version
 * on develop, merges develop into main with a merge commit and tags that commit; a second run with the same version
 * is refused before it merges; a red CI of develop stops before the merge. The same flow against a real Gitea is in
 * gitea.it.test.ts.
 */
import type { MergeBranchInput } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeGitProvider } from '../src/git/fake.js';
import { releaseMaster, stepStatus as status, type ReleaseMaster } from './release-pipeline.js';

const DEV = 'd'.repeat(40);
const MAIN = 'a'.repeat(40);
const MERGE = 'e'.repeat(40);

let m: ReleaseMaster;
let git: FakeGitProvider;

beforeEach(async () => {
  git = new FakeGitProvider('acme');
  git.repos.set('vibemachine', { name: 'vibemachine' } as never);
  git.heads.set('vibemachine:develop', DEV);
  git.heads.set('vibemachine:main', MAIN);
  git.files.set('vibemachine', new Map([['package.json', '{\n  "name": "vibemachine",\n  "version": "0.5.1"\n}\n']]));
  git.checks.set(`vibemachine:${DEV}`, [{ name: 'gate', state: 'success', url: null, description: '' }]);
  // A merge moves main to the merge commit (the fake keeps no history of its own).
  const merge = git.mergeBranch.bind(git);
  git.mergeBranch = async (input: MergeBranchInput) => {
    const r = await merge(input);
    if (r.status !== 'merged') return r;
    git.heads.set(`vibemachine:${input.base}`, MERGE);
    return { status: 'merged', sha: MERGE };
  };
  m = await releaseMaster({ git, repo: 'vibemachine' });
});
afterEach(async () => {
  await m.close();
});

describe('release pipeline (VM-1361)', () => {
  it('saves as shipped (manual, approval on); its dry-run reads the version and finds the tag free', async () => {
    const id = await m.addRelease();
    const created = await m.call('GET', `/pipelines/${id}`, m.owner);
    expect(created.body).toMatchObject({ name: 'release', approval: true, triggers: [{ type: 'manual' }] });
    const plan = await m.call('POST', `/pipelines/${id}/test`, m.owner, {});
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const steps = plan.body.steps as { name: string; checks: { check: string; status: string; detail: string }[] }[];
    expect(steps.map((s) => s.name)).toEqual(['version', 'new-version', 'develop-green', 'merge', 'tag']);
    const check = (name: string) => steps.find((s) => s.name === name)!.checks.find((c) => c.check === 'git')!;
    expect(check('version')).toMatchObject({ status: 'ok', detail: expect.stringContaining('now: 0.5.1') });
    expect(check('develop-green')).toMatchObject({ status: 'ok', detail: expect.stringContaining('1 checks green') });
    expect(check('merge').status).toBe('ok');
    expect(plan.body.ok, JSON.stringify(plan.body)).toBe(true);
  });

  it('merges develop into main with a merge commit and tags it; the same version again is refused', async () => {
    const id = await m.addRelease();
    const first = await m.release(id);
    expect(first.status, JSON.stringify(first.steps)).toBe('succeeded');
    expect(git.merges).toEqual([
      { repo: 'vibemachine', head: 'develop', base: 'main', title: 'Release v0.5.1', noFastForward: true },
    ]);
    expect(git.tagged).toEqual([{ repo: 'vibemachine', name: 'v0.5.1', ref: MERGE, message: 'VibeMachine v0.5.1' }]);
    expect(git.tags.get('vibemachine:v0.5.1')).toBe(MERGE);
    expect(first.logs.version).toContain('package.json version of develop in workspace on repo-host: 0.5.1');

    // develop moves on without a version bump: refused before anything is merged.
    git.heads.set('vibemachine:develop', 'f'.repeat(40));
    const second = await m.release(id);
    expect(second.status).toBe('failed');
    expect(status(second)).toMatchObject({ version: 'succeeded', 'new-version': 'failed' });
    expect(second.steps.find((s) => s.name === 'new-version')!.error).toBe(
      `tag v0.5.1 exists already (at ${MERGE.slice(0, 12)}) in workspace`,
    );
    for (const s of ['develop-green', 'merge', 'tag']) expect(status(second)[s]).not.toBe('succeeded');
    expect(git.merges).toHaveLength(1);
    expect(git.tagged).toHaveLength(1);
  });

  it('a red CI of develop stops the release before the merge', async () => {
    git.checks.set(`vibemachine:${DEV}`, [
      { name: 'gate', state: 'failure', url: null, description: 'exit 1' },
      { name: 'e2e', state: 'pending', url: null, description: '' },
    ]);
    const id = await m.addRelease();
    const run = await m.release(id);
    expect(run.status).toBe('failed');
    expect(status(run)).toMatchObject({ version: 'succeeded', 'new-version': 'succeeded', 'develop-green': 'failed' });
    expect(run.steps.find((s) => s.name === 'develop-green')!.error).toBe(
      `CI of develop (${DEV.slice(0, 12)}) is not green: failing: gate; still running: e2e`,
    );
    expect(git.merges).toEqual([]);
    expect(git.tagged).toEqual([]);
  });
});
