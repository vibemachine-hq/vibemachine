/**
 * The release pipelines (tasks VM-1361, VM-1388: docs/pipelines/release.yaml and nightly-promote.yaml) through the
 * app on the fake git provider. nightly-promote: saves as shipped (green Nightly + schedule + manual, no approval);
 * merges into main the newest develop commit that passed the `Nightly gate` check, letting the host fast-forward — also when develop
 * moved on since the gate (VM-1405); no green gate among the last 50 commits leaves main alone. release: tags main v<version> (no
 * merge) once CI of main is green; a version tagged before and a red main are refused before the tag. The same flow
 * against a real Gitea is in gitea.it.test.ts.
 */
import type { CiRunInfo, MergeBranchInput } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeGitProvider } from '../src/git/fake.js';
import {
  DISPATCH_YAML,
  NIGHTLY_YAML,
  PROMOTE_YAML,
  releaseMaster,
  SET_VERSION_YAML,
  stepStatus as status,
  versionFiles as files,
  type ReleaseMaster,
} from './release-pipeline.js';

const DEV = 'd'.repeat(40);
const MAIN = 'a'.repeat(40);

const versionFiles = (v: string) => new Map(files(v).map((f) => [f.path, f.content]));
const versions = () =>
  [...git.files.get('vibemachine')!].map(([, c]) =>
    /"version": "([^"]+)"|VERSION = '([^']+)'/.exec(c)!.slice(1).find(Boolean),
  );

let m: ReleaseMaster;
let git: FakeGitProvider;

beforeEach(async () => {
  git = new FakeGitProvider('acme');
  git.repos.set('vibemachine', { name: 'vibemachine' } as never);
  git.heads.set('vibemachine:develop', DEV);
  git.heads.set('vibemachine:main', MAIN);
  git.files.set('vibemachine', versionFiles('0.5.1'));
  git.checks.set(`vibemachine:${MAIN}`, [{ name: 'CI', state: 'success', url: null, description: '' }]);
  git.checks.set(`vibemachine:${DEV}`, [{ name: 'Nightly gate', state: 'success', url: null, description: '' }]);
  // A fast-forward moves main to develop's head (the fake keeps no history of its own).
  const merge = git.mergeBranch.bind(git);
  git.mergeBranch = async (input: MergeBranchInput) => {
    const r = await merge(input);
    if (r.status !== 'merged') return r;
    const head = input.sha ?? git.heads.get(`vibemachine:${input.head}`)!;
    git.heads.set(`vibemachine:${input.base}`, head);
    return { status: 'fast_forward', sha: head };
  };
  m = await releaseMaster({ git, repo: 'vibemachine' });
});
afterEach(async () => {
  await m.close();
});

describe('nightly-promote pipeline (VM-1388)', () => {
  it('saves as shipped (green Nightly, schedule fallback and manual, no approval); its dry-run finds the gate green', async () => {
    const id = await m.addRelease(PROMOTE_YAML);
    const created = await m.call('GET', `/pipelines/${id}`, m.owner);
    expect(created.body).toMatchObject({
      name: 'nightly-promote',
      approval: false,
      // VM-1845: a green Nightly on develop starts it at once; the 07:00 cron stays as the fallback.
      triggers: [
        { type: 'ci', workflow: 'nightly.yml', branch: 'develop', conclusion: 'success' },
        { type: 'schedule', cron: '0 7 * * *' },
        { type: 'manual' },
      ],
    });
    const plan = await m.call('POST', `/pipelines/${id}/test`, m.owner, {});
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const steps = plan.body.steps as { name: string; checks: { check: string; status: string; detail: string }[] }[];
    expect(steps.map((s) => s.name)).toEqual(['gate', 'promote']);
    const check = (name: string) => steps.find((s) => s.name === name)!.checks.find((c) => c.check === 'git')!;
    expect(check('gate')).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining(`newest green Nightly gate of develop in workspace on `),
    });
    expect(check('gate').detail).toContain(`${DEV.slice(0, 12)} (the head)`);
    expect(check('promote').detail).toContain('fast-forward where possible');
    expect(plan.body.ok, JSON.stringify(plan.body)).toBe(true);
  });

  it('its dry-run resolves the gate while a second Nightly on the same commit still runs (VM-1564)', async () => {
    const id = await m.addRelease(PROMOTE_YAML);
    git.checks.set(`vibemachine:${DEV}`, [
      { name: 'Nightly gate', state: 'pending', url: null, description: '' },
      { name: 'Nightly gate', state: 'success', url: null, description: '', completed_at: '2026-12-11T08:50:59Z' },
    ]);
    const plan = await m.call('POST', `/pipelines/${id}/test`, m.owner, {});
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const steps = plan.body.steps as { name: string; checks: { check: string; status: string; detail: string }[] }[];
    const gate = steps.find((s) => s.name === 'gate')!.checks.find((c) => c.check === 'git')!;
    expect(gate).toMatchObject({ status: 'ok' });
    expect(gate.detail).toContain(`${DEV.slice(0, 12)} (the head)`);
    expect(plan.body.ok, JSON.stringify(plan.body)).toBe(true);
    // A newer red run on the same commit is red: nothing to promote.
    git.checks.set(`vibemachine:${DEV}`, [
      { name: 'Nightly gate', state: 'success', url: null, description: '', completed_at: '2026-12-11T08:50:59Z' },
      { name: 'Nightly gate', state: 'failure', url: null, description: '', completed_at: '2026-12-11T08:51:24Z' },
    ]);
    const red = await m.call('POST', `/pipelines/${id}/test`, m.owner, {});
    const redSteps = red.body.steps as { name: string; checks: { check: string; status: string; detail: string }[] }[];
    expect(redSteps.find((s) => s.name === 'gate')!.checks.find((c) => c.check === 'git')!.detail).toContain(
      'failing: Nightly gate',
    );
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
    git.history.set('vibemachine:develop', [next]);
    git.checks.set(`vibemachine:${next}`, [
      { name: 'CI', state: 'success', url: null, description: '' },
      { name: 'Nightly gate', state: 'failure', url: null, description: '' },
    ]);
    const red = await m.promote(id);
    // Nothing to promote is no failure (VM-1563): the run succeeds, promote is skipped with the reason.
    expect(red.status, JSON.stringify(red.steps)).toBe('succeeded');
    expect(status(red)).toMatchObject({ gate: 'succeeded', promote: 'skipped' });
    expect(red.steps.find((s) => s.name === 'promote')!.error).toBe(
      `skipped: no green Nightly gate on the last 1 commits of develop (newest ${next.slice(0, 12)}; head ${next.slice(0, 12)}: failing: Nightly gate): nothing to promote`,
    );
    git.checks.set(`vibemachine:${next}`, [{ name: 'CI', state: 'success', url: null, description: '' }]);
    const none = await m.promote(id);
    expect(none.status).toBe('succeeded');
    expect(none.steps.find((s) => s.name === 'promote')!.error).toContain(
      'no green Nightly gate on the last 1 commits',
    );
    expect(git.merges).toHaveLength(1);
    expect(git.heads.get('vibemachine:main')).toBe(DEV);
  });

  it('develop moved on after the gate: the tested commit is merged, not the untested head (VM-1405)', async () => {
    const id = await m.addRelease(PROMOTE_YAML);
    // Runs merged three commits into develop after the night's gate; the newest has a running gate of its own.
    const newer = ['c'.repeat(40), 'e'.repeat(40), 'f'.repeat(40)];
    git.heads.set('vibemachine:develop', newer[0]!);
    git.history.set('vibemachine:develop', [...newer, DEV, MAIN]);
    git.checks.set(`vibemachine:${newer[0]}`, [{ name: 'Nightly gate', state: 'pending', url: null, description: '' }]);
    const run = await m.promote(id);
    expect(run.status, JSON.stringify(run.steps)).toBe('succeeded');
    expect(git.merges).toEqual([
      {
        repo: 'vibemachine',
        head: 'develop',
        base: 'main',
        title: 'Merge nightly-tested develop into main',
        noFastForward: false,
        sha: DEV,
      },
    ]);
    expect(git.heads.get('vibemachine:main')).toBe(DEV);
    expect(git.heads.get('vibemachine:develop')).toBe(newer[0]);

    // develop moves again between the gate step and the merge: still exactly the tested commit.
    const later = 'b'.repeat(40);
    git.checks.set(`vibemachine:${newer[1]}`, [{ name: 'Nightly gate', state: 'success', url: null, description: '' }]);
    const recent = git.recentCommits.bind(git);
    let calls = 0;
    git.recentCommits = async (repo: string, ref: string, limit: number) => {
      if (++calls === 2) {
        git.heads.set('vibemachine:develop', later);
        git.history.set('vibemachine:develop', [later, ...newer, DEV, MAIN]);
      }
      return recent(repo, ref, limit);
    };
    const again = await m.promote(id);
    expect(again.status, JSON.stringify(again.steps)).toBe('succeeded');
    expect(git.merges[1]).toMatchObject({ sha: newer[1] });
    expect(git.heads.get('vibemachine:main')).toBe(newer[1]);
  });

  it('a host that merges only branch heads leaves main alone when develop moved on', async () => {
    const id = await m.addRelease(PROMOTE_YAML);
    git.capabilities.mergeCommit = false;
    git.heads.set('vibemachine:develop', 'c'.repeat(40));
    git.history.set('vibemachine:develop', ['c'.repeat(40), DEV]);
    const run = await m.promote(id);
    expect(status(run)).toMatchObject({ gate: 'succeeded', promote: 'failed' });
    expect(run.steps.find((s) => s.name === 'promote')!.error).toContain('merges only branch heads: nothing merged');
    expect(git.merges).toEqual([]);
    expect(git.heads.get('vibemachine:main')).toBe(MAIN);
  });
});

describe('nightly-dispatch pipeline (VM-1563)', () => {
  it('saves as shipped and starts the Nightly on develop with fallback; its dry-run names the workflow', async () => {
    const id = await m.addRelease(DISPATCH_YAML);
    const created = await m.call('GET', `/pipelines/${id}`, m.owner);
    expect(created.body).toMatchObject({
      name: 'nightly-dispatch',
      approval: false,
      triggers: [{ type: 'schedule', cron: '20 5 * * *' }, { type: 'manual' }],
    });
    const plan = await m.call('POST', `/pipelines/${id}/test`, m.owner, {});
    expect(plan.body.ok, JSON.stringify(plan.body)).toBe(true);
    expect(JSON.stringify(plan.body)).toContain('would start nightly.yml on develop');
    const run = await m.promote(id);
    expect(run.status, JSON.stringify(run.steps)).toBe('succeeded');
    expect(git.dispatched).toEqual([
      { repo: 'vibemachine', workflow: 'nightly.yml', ref: 'develop', inputs: { fallback: 'true' } },
    ]);
    const step = run.steps.find((s) => s.name === 'nightly')!;
    expect(step.outputs.run_id).toBe('1000');
    expect(step.outputs.url).toContain('/actions/runs/1000');
  });
});

describe('release-nightly pipeline (VM-1846)', () => {
  const TAG = '0.5.1-nightly.20261213';
  const IMAGES_URL = 'https://forge.example.com/acme/vibemachine/actions/runs/2000';
  /** The forced Nightly ends `nightly` on develop's head; the push to main starts an Images run ending `images`. */
  const night = (nightly: string, images: string) => {
    git.onCiRead = (r) => {
      if (r.path.endsWith('/nightly.yml')) Object.assign(r, { status: 'completed', conclusion: nightly, sha: DEV });
    };
    const merge = git.mergeBranch.bind(git);
    git.mergeBranch = async (input: MergeBranchInput) => {
      const r = await merge(input);
      if ('sha' in r && r.sha) {
        const run: CiRunInfo = {
          ...git.ciRunList.get('vibemachine')![0]!,
          id: '2000',
          workflow: 'Images',
          path: '.github/workflows/images.yml',
          branch: 'main',
          sha: r.sha,
          event: 'push',
          status: 'completed',
          conclusion: images,
          url: IMAGES_URL,
          failed_jobs: images === 'success' ? [] : ['Merge manifests'],
        };
        git.ciRunList.set('vibemachine', [run, ...git.ciRunList.get('vibemachine')!]);
        if (images === 'success') git.tags.set(`vibemachine:${TAG}`, r.sha);
      }
      return r;
    };
  };

  it('saves as shipped (manual, no approval); its dry-run says what each step waits for', async () => {
    const id = await m.addRelease(NIGHTLY_YAML);
    expect((await m.call('GET', `/pipelines/${id}`, m.owner)).body).toMatchObject({
      name: 'release-nightly',
      approval: false,
      triggers: [{ type: 'manual' }],
    });
    const plan = await m.call('POST', `/pipelines/${id}/test`, m.owner, {});
    expect(plan.body.ok, JSON.stringify(plan.body)).toBe(true);
    const steps = plan.body.steps as { name: string; checks: { check: string; detail: string }[] }[];
    expect(steps.map((s) => s.name)).toEqual(['nightly', 'nightly-done', 'gate', 'promote', 'images']);
    const detail = (name: string) => steps.find((s) => s.name === name)!.checks.find((c) => c.check === 'git')!.detail;
    expect(detail('nightly-done')).toBe(
      'would wait for run {{steps.nightly.outputs.run_id}} of nightly.yml in workspace on repo-host',
    );
    expect(detail('images')).toBe(
      'would wait for the newest images.yml run on main of {{steps.promote.outputs.sha}} in workspace on repo-host',
    );
  });

  it('a green night ends with the pre-release tag of the promoted commit', async () => {
    night('success', 'success');
    const run = await m.promote(await m.addRelease(NIGHTLY_YAML));
    expect(run.status, JSON.stringify(run.steps)).toBe('succeeded');
    expect(git.dispatched).toEqual([
      { repo: 'vibemachine', workflow: 'nightly.yml', ref: 'develop', inputs: { force: 'true' } },
    ]);
    expect(run.steps.find((s) => s.name === 'nightly-done')!.outputs).toMatchObject({
      run_id: '1000',
      conclusion: 'success',
      sha: DEV,
    });
    expect(git.heads.get('vibemachine:main')).toBe(DEV);
    expect(run.steps.find((s) => s.name === 'images')!.outputs).toEqual({
      run_id: '2000',
      conclusion: 'success',
      url: IMAGES_URL,
      sha: DEV,
      tags: TAG,
      release: '',
    });
    expect(run.logs.images).toContain(`tags at ${DEV.slice(0, 12)}: ${TAG}`);
  });

  it('a red Nightly fails at nightly-done with its URL; main stays', async () => {
    night('failure', 'success');
    const run = await m.promote(await m.addRelease(NIGHTLY_YAML));
    expect(run.status).toBe('failed');
    expect(status(run)).toMatchObject({ nightly: 'succeeded', 'nightly-done': 'failed', promote: 'skipped' });
    expect(run.steps.find((s) => s.name === 'nightly-done')!.error).toBe(
      'nightly.yml run 1000 ended failure: https://forge.example.com/acme/vibemachine/actions/runs/1000',
    );
    expect(git.heads.get('vibemachine:main')).toBe(MAIN);
  });

  it('a red Images run fails at images with its URL and failed jobs', async () => {
    night('success', 'failure');
    const run = await m.promote(await m.addRelease(NIGHTLY_YAML));
    expect(run.status).toBe('failed');
    expect(status(run)).toMatchObject({ promote: 'succeeded', images: 'failed' });
    expect(run.steps.find((s) => s.name === 'images')!.error).toBe(
      `images.yml run 2000 ended failure (failed: Merge manifests): ${IMAGES_URL}`,
    );
    expect(git.tags.has(`vibemachine:${TAG}`)).toBe(false);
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
    expect(steps.map((s) => s.name)).toEqual(['version', 'new-version', 'main-green', 'tag', 'next-version']);
    const check = (name: string) => steps.find((s) => s.name === name)!.checks.find((c) => c.check === 'git')!;
    expect(check('version')).toMatchObject({ status: 'ok', detail: expect.stringContaining('of main') });
    expect(check('main-green')).toMatchObject({ status: 'ok', detail: expect.stringContaining('1 checks green') });
    expect(check('next-version')).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining('develop in workspace on repo-host is 0.5.1 now; would set the patch after'),
    });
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
    // VM-1479: develop moves to the next patch in every file, one commit after the tag.
    expect(versions()).toEqual(Array(8).fill('0.5.2'));
    expect(git.commits.get('vibemachine')).toEqual([
      {
        sha: expect.any(String),
        message: 'chore(release): develop moves to the version after v0.5.1',
        changed: [...git.files.get('vibemachine')!.keys()],
      },
    ]);
    expect(first.steps.find((s) => s.name === 'next-version')!.outputs).toMatchObject({
      version: '0.5.2',
      previous: '0.5.1',
      changed: 'true',
    });

    // main moves on without a version bump (develop's bump has not reached it): refused before the tag.
    git.heads.set('vibemachine:main', 'f'.repeat(40));
    git.files.set('vibemachine', versionFiles('0.5.1'));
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

describe('set-version pipeline (VM-1479)', () => {
  it('sets a higher version on develop in every file with the owner approval; lower, equal or invalid ones change nothing', async () => {
    const id = await m.addRelease(SET_VERSION_YAML);
    expect((await m.call('GET', `/pipelines/${id}`, m.owner)).body).toMatchObject({
      name: 'set-version',
      approval: true,
      triggers: [{ type: 'manual' }],
    });
    for (const [v, error] of [
      ['0.5.1', '0.5.1 is not higher than the current version 0.5.1: nothing written'],
      ['0.4.0', '0.4.0 is not higher than the current version 0.5.1: nothing written'],
      ['0.6', 'version "0.6" is not a version X.Y.Z'],
      ['', 'version "" is not a version X.Y.Z'],
    ] as const) {
      const run = await m.release(id, { name: 'set-version', vars: { VERSION: v } });
      expect(run.status, v).toBe('failed');
      expect(run.steps[0]!.error, v).toContain(error);
    }
    expect(git.commits.get('vibemachine')).toBeUndefined();
    const ok = await m.release(id, { name: 'set-version', vars: { VERSION: '0.6.0' } });
    expect(ok.status, JSON.stringify(ok.steps)).toBe('succeeded');
    expect(versions()).toEqual(Array(8).fill('0.6.0'));
    expect(git.commits.get('vibemachine')![0]!.message).toBe('chore(release): develop moves to version 0.6.0');

    // The release of 0.5.1 afterwards leaves develop at 0.6.0 (past the next patch already).
    const rel = await m.release(await m.addRelease());
    expect(rel.status, JSON.stringify(rel.steps)).toBe('succeeded');
    expect(git.tags.has('vibemachine:v0.6.0')).toBe(true); // the fake has one tree: main reads 0.6.0 too
    expect(versions()).toEqual(Array(8).fill('0.6.1'));
  });
});
