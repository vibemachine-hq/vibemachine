/**
 * The git pipeline target (tasks VM-1359, VM-1361, VM-1479) on the fake git provider: merge, tag, check_ci,
 * read_file, check_tag, set_version, placeholders, dry-run.
 */
import { type CiRunInfo, PipelineStep as PipelineStepSchema, type PipelineStep } from '@vibem/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { stepContext } from '../../../test/pipeline-step-context.js';
import { FakeGitProvider } from '../../git/fake.js';
import { GitProviderError } from '../../git/provider.js';
import {
  fileValue,
  GitTarget,
  targetVersion,
  verdict,
  versionEdit,
  WAIT_ERRORS_MAX,
  type GitTargetOptions,
} from './git.js';

const PROJECT = '01JPROJ0000000000000000000';
const DEV = 'd'.repeat(40);
const MAIN = 'a'.repeat(40);

const step = (git: Record<string, unknown>): PipelineStep =>
  ({ name: 'release', target: { git: { ...git } } }) as PipelineStep;
const pipeline = { id: 'p1', project_id: PROJECT, name: 'release' };

describe('GitTarget', () => {
  let git: FakeGitProvider;
  let resolved: { projectId: string; opts: { integration?: string; repo?: string } }[];
  let target: GitTarget;
  const options = (over: Partial<GitTargetOptions> = {}): GitTargetOptions => ({
    resolve: async (projectId, opts) => {
      resolved.push({ projectId, opts });
      return {
        integration: 'github-hq',
        repo: 'app',
        label: 'workspace',
        git,
        scrub: (t) => t.replace('s3cret', '***'),
      };
    },
    identity: () => ({ name: 'Release Bot', email: 'release@example.com' }),
    ...over,
  });

  beforeEach(() => {
    git = new FakeGitProvider('acme');
    git.repos.set('app', { name: 'app' } as never);
    git.heads.set('app:develop', DEV);
    git.heads.set('app:main', MAIN);
    resolved = [];
    target = new GitTarget(options());
  });

  it('merge: a merge commit through the repo host, never a fast-forward, with the project identity', async () => {
    const ctx = stepContext(step({ action: 'merge', from: 'develop', into: 'main', repo: 'workspace' }));
    const res = await target.run(ctx);
    expect(res).toEqual({ exit_code: 0, output: 'sha=m1\nmerged=true\n' });
    expect(resolved).toEqual([{ projectId: PROJECT, opts: { repo: 'workspace' } }]);
    expect(git.merges).toEqual([
      {
        repo: 'app',
        head: 'develop',
        base: 'main',
        title: 'Merge develop into main',
        noFastForward: true,
        identity: { name: 'Release Bot', email: 'release@example.com' },
      },
    ]);
    expect(ctx.logged()).toContain('merging develop into main in workspace on github-hq');
  });

  it('merge: already merged is a success without a commit; a conflict fails naming the paths; missing fails', async () => {
    git.mergeOutcomes.set('app:develop', { status: 'up_to_date' });
    expect(await target.run(stepContext(step({ action: 'merge', from: 'develop', into: 'main' })))).toEqual({
      exit_code: 0,
      output: `sha=${MAIN}\nmerged=false\n`,
    });
    const files = Array.from({ length: 25 }, (_, i) => `src/f${i}.ts`);
    git.mergeOutcomes.set('app:develop', { status: 'conflict', files });
    const ctx = stepContext(step({ action: 'merge', from: 'develop', into: 'main', message: 'Release 1.2' }));
    const res = await target.run(ctx);
    expect(res.exit_code).toBe(1);
    expect(res.error).toMatch(/^develop does not merge cleanly into main: src\/f0\.ts, .*src\/f19\.ts and 5 more$/);
    expect(ctx.logged()).toContain('src/f24.ts');
    git.mergeOutcomes.set('app:develop', { status: 'missing', message: 'branch develop not found in app' });
    expect(await target.run(stepContext(step({ action: 'merge', from: 'develop', into: 'main' })))).toEqual({
      exit_code: 1,
      error: 'branch develop not found in app',
    });
    // A branch rule is named as such, not as a conflict (VM-2250).
    const message = 'GitHub refused to merge develop into main (409): Repository rule violations found';
    git.mergeOutcomes.set('app:develop', { status: 'refused', message });
    expect(await target.run(stepContext(step({ action: 'merge', from: 'develop', into: 'main' })))).toEqual({
      exit_code: 1,
      error: message,
    });
  });

  it('merge: fast_forward lets the host fast-forward; expect merges exactly the checked commit (VM-1388, VM-1405)', async () => {
    const ff = step({ action: 'merge', from: 'develop', into: 'main', fast_forward: true, expect: DEV.slice(0, 12) });
    expect(await target.run(stepContext(ff))).toEqual({ exit_code: 0, output: 'sha=m1\nmerged=true\n' });
    expect(git.merges[0]).toMatchObject({ head: 'develop', base: 'main', noFastForward: false });
    expect(git.merges[0]!.sha).toBeUndefined(); // the head is the checked commit: a plain branch merge
    // develop moved on since the check: the checked commit is merged, not the untested head.
    const E = 'e'.repeat(40);
    git.heads.set('app:develop', E);
    git.history.set('app:develop', [E, 'f'.repeat(40), DEV]);
    const moved = stepContext(ff);
    expect(await target.run(moved)).toEqual({ exit_code: 0, output: 'sha=m2\nmerged=true\n' });
    expect(git.merges[1]).toMatchObject({ head: 'develop', base: 'main', sha: DEV, noFastForward: false });
    expect(moved.logged()).toContain(`develop moved on to eeeeeeeeeeee; merging the checked commit ${DEV}`);
    // Not on develop (any more): nothing merged.
    git.history.set('app:develop', [E]);
    expect(await target.run(stepContext(ff))).toEqual({
      exit_code: 1,
      error: 'dddddddddddd is not one of the last 100 commits of develop: nothing merged',
    });
    // The checked commit is main's head already: a success without a commit on any host.
    git.capabilities.mergeCommit = false;
    const atMain = step({ action: 'merge', from: 'develop', into: 'main', expect: MAIN });
    expect(await target.run(stepContext(atMain))).toEqual({ exit_code: 0, output: `sha=${MAIN}\nmerged=false\n` });
    git.capabilities.mergeCommit = true;
    // A host that merges only branch heads refuses instead of merging the untested head.
    git.history.set('app:develop', [E, DEV]);
    git.capabilities.mergeCommit = false;
    expect(await target.run(stepContext(ff))).toEqual({
      exit_code: 1,
      error:
        'develop is eeeeeeeeeeee now, not the expected dddddddddddd, and github-hq merges only branch heads: nothing merged',
    });
    git.capabilities.mergeCommit = true;
    const short = step({ action: 'merge', from: 'develop', into: 'main', expect: 'dddd' });
    expect((await target.run(stepContext(short))).exit_code).toBe(1); // a prefix shorter than 7 never matches
    const filled = stepContext(
      step({ action: 'merge', from: 'develop', into: 'main', expect: '{{steps.gate.outputs.sha}}' }),
      {
        outputs: { gate: { sha: E } },
      },
    );
    expect(await target.run(filled)).toEqual({ exit_code: 0, output: 'sha=m3\nmerged=true\n' });
    expect(git.merges).toHaveLength(3);
    expect(git.merges[2]!.noFastForward).toBe(true);
    expect(git.merges[2]!.sha).toBeUndefined();
  });

  it('check_ci with search: the newest commit of the branch with a green check, passing over newer ones (VM-1405)', async () => {
    const [E, F] = ['e'.repeat(40), 'f'.repeat(40)];
    git.heads.set('app:develop', E);
    git.history.set('app:develop', [E, F, DEV, MAIN]);
    const gate = (name: string, state: 'success' | 'failure' | 'pending') => [
      { name, state, url: null, description: '' },
    ];
    git.checks.set(`app:${E}`, gate('Nightly gate', 'pending'));
    git.checks.set(`app:${F}`, gate('CI', 'success'));
    git.checks.set(`app:${DEV}`, gate('Nightly gate', 'success'));
    git.checks.set(`app:${MAIN}`, gate('Nightly gate', 'success'));
    const search = step({ action: 'check_ci', ref: 'develop', check: 'Nightly gate', search: 50 });
    const ctx = stepContext(search);
    expect(await target.run(ctx)).toEqual({ exit_code: 0, output: `sha=${DEV}\nhead=${E}\nbehind=2\n` });
    expect(ctx.logged()).toContain('eeeeeeeeeeee (head of develop): still running: Nightly gate');
    expect(ctx.logged()).toContain('ffffffffffff: no check named Nightly gate');
    expect(ctx.logged()).toContain(`develop moved on by 2 commits since; the newest green Nightly gate is ${DEV}`);
    // The head green: behind 0.
    git.checks.set(`app:${E}`, gate('Nightly gate', 'success'));
    expect(await target.run(stepContext(search))).toEqual({ exit_code: 0, output: `sha=${E}\nhead=${E}\nbehind=0\n` });
    // Only as far back as search reaches; none green fails the step and says why.
    git.checks.set(`app:${E}`, gate('Nightly gate', 'failure'));
    const two = step({ action: 'check_ci', ref: 'develop', check: 'Nightly gate', search: 2 });
    expect(await target.run(stepContext(two))).toEqual({
      exit_code: 1,
      error:
        'no green Nightly gate on the last 2 commits of develop (newest eeeeeeeeeeee; head eeeeeeeeeeee: failing: Nightly gate): nothing to promote',
    });
    expect(await target.run(stepContext({ ...two, target: { git: { ...two.target.git!, ref: 'gone' } } }))).toEqual({
      exit_code: 1,
      error: 'branch gone not found',
    });
    // The dry-run says which commit it would take.
    const plan = await target.dryRun(search, pipeline);
    expect(plan[0]).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining('dddddddddddd (2 commits behind the head)'),
    });
    // A host that cannot list commits.
    (git as { recentCommits?: unknown }).recentCommits = undefined;
    expect(await target.run(stepContext(search))).toEqual({ exit_code: 1, error: 'github-hq cannot list commits' });
  });

  it('check_ci: a completed green gate counts while a newer run of it still goes; the newest completed decides (VM-1563)', async () => {
    const run = (state: 'success' | 'failure' | 'pending', completed_at: string | null, url: string | null = null) => ({
      name: 'Nightly gate',
      state,
      url,
      description: '',
      ...(completed_at ? { completed_at } : {}),
    });
    git.heads.set('app:develop', DEV);
    git.history.set('app:develop', [DEV, MAIN]);
    // 08:51Z on 2026-12-11: Nightly 1 green on the head, Nightly 2 on the same commit still in progress.
    git.checks.set(`app:${DEV}`, [run('pending', null), run('success', '2026-12-11T08:50:00Z')]);
    const search = step({ action: 'check_ci', ref: 'develop', check: 'Nightly gate', search: 50 });
    const ctx = stepContext(search);
    expect(await target.run(ctx)).toEqual({ exit_code: 0, output: `sha=${DEV}\nhead=${DEV}\nbehind=0\n` });
    expect(ctx.logged()).toContain('1 checks green; a newer run is still running');
    // Every run of the check is read, not only GitHub's newest per name.
    expect(git.historyReads).toContain(`app:${DEV}`);
    const single = step({ action: 'check_ci', ref: 'develop', check: 'Nightly gate' });
    expect(await target.run(stepContext(single))).toEqual({ exit_code: 0, output: `sha=${DEV}\n` });
    // The newest completed run decides: green then red = red; red then green = green.
    git.checks.set(`app:${DEV}`, [run('success', '2026-12-11T02:00:00Z'), run('failure', '2026-12-11T03:00:00Z')]);
    expect((await target.run(stepContext(single))).exit_code).toBe(1);
    git.checks.set(`app:${DEV}`, [run('failure', '2026-12-11T02:00:00Z'), run('success', '2026-12-11T03:00:00Z')]);
    expect((await target.run(stepContext(single))).exit_code).toBe(0);
    // Only running ones: still running, as before.
    git.checks.set(`app:${DEV}`, [run('pending', null)]);
    expect(verdict([run('pending', null)], 'Nightly gate')).toEqual({ ok: false, text: 'still running: Nightly gate' });
    expect(verdict([run('failure', '2026-12-11T03:00:00Z'), run('pending', null)], 'Nightly gate')).toEqual({
      ok: false,
      text: 'failing: Nightly gate; a newer run is still running',
    });
    // Without a check name every check counts as before (a running one is not green).
    expect(verdict([run('success', 'x'), { ...run('pending', null), name: 'CI' }]).ok).toBe(false);
  });

  it('check_ci on_not_green end_run: no green gate ends the run as a success with the reason and the red run linked (VM-1563)', async () => {
    git.heads.set('app:develop', DEV);
    git.history.set('app:develop', [DEV, MAIN]);
    const red = 'https://github.com/acme/app/actions/runs/48714563482/job/1';
    git.checks.set(`app:${DEV}`, [
      { name: 'Nightly gate', state: 'failure', url: red, description: '', completed_at: '2026-12-11T04:45:00Z' },
    ]);
    git.checks.set(`app:${MAIN}`, [{ name: 'CI', state: 'success', url: null, description: '' }]);
    const gate = step({
      action: 'check_ci',
      ref: 'develop',
      check: 'Nightly gate',
      search: 50,
      on_not_green: 'end_run',
    });
    const why = `no green Nightly gate on the last 2 commits of develop (newest dddddddddddd; head dddddddddddd: failing: Nightly gate ${red}): nothing to promote`;
    expect(await target.run(stepContext(gate))).toEqual({ exit_code: 0, end_run: why });
    // Without it the same is a failed step.
    const { on_not_green: _drop, ...plain } = gate.target.git!;
    expect(await target.run(stepContext({ ...gate, target: { git: plain } }))).toEqual({ exit_code: 1, error: why });
    // A single commit that is not green ends the run too.
    const one = step({ action: 'check_ci', ref: 'develop', check: 'Nightly gate', on_not_green: 'end_run' });
    expect(await target.run(stepContext(one))).toEqual({
      exit_code: 0,
      end_run: 'CI of develop (dddddddddddd) is not green: failing: Nightly gate',
    });
  });

  it('tag: created at the ref (annotated with a message), an existing tag fails and is not moved', async () => {
    const ctx = stepContext(step({ action: 'tag', name: 'v1.2.0', ref: 'main', message: 'Release 1.2.0' }));
    expect(await target.run(ctx)).toEqual({ exit_code: 0, output: `tag=v1.2.0\nsha=${MAIN}\n` });
    expect(git.tagged).toEqual([
      {
        repo: 'app',
        name: 'v1.2.0',
        ref: 'main',
        message: 'Release 1.2.0',
        identity: { name: 'Release Bot', email: 'release@example.com' },
      },
    ]);
    git.heads.set('app:main', 'b'.repeat(40));
    const again = await target.run(stepContext(step({ action: 'tag', name: 'v1.2.0', ref: 'main' })));
    expect(again).toEqual({ exit_code: 1, error: 'tag v1.2.0 exists already (at aaaaaaaaaaaa): tags are never moved' });
    expect(git.tags.get('app:v1.2.0')).toBe(MAIN);
    const missing = await target.run(stepContext(step({ action: 'tag', name: 'v2', ref: 'nope' })));
    expect(missing).toEqual({ exit_code: 1, error: 'ref nope not found in app' });
  });

  it('reports a moved branch and a new tag of the project repo for its auto mirrors, nothing else (VM-1389)', async () => {
    const written: unknown[] = [];
    target = new GitTarget(
      options({
        onRefWritten: (...args) => {
          written.push(args);
          throw new Error('a failing listener never fails the step');
        },
      }),
    );
    const merge = step({ action: 'merge', from: 'develop', into: 'main', fast_forward: true });
    expect((await target.run(stepContext(merge))).exit_code).toBe(0);
    git.mergeOutcomes.set('app:develop', { status: 'up_to_date' });
    expect((await target.run(stepContext(merge))).exit_code).toBe(0);
    git.mergeOutcomes.set('app:develop', { status: 'conflict', files: ['a.ts'] });
    expect((await target.run(stepContext(merge))).exit_code).toBe(1);
    expect((await target.run(stepContext(step({ action: 'tag', name: 'v1.2.0', ref: 'main' })))).exit_code).toBe(0);
    expect((await target.run(stepContext(step({ action: 'tag', name: 'v1.2.0', ref: 'main' })))).exit_code).toBe(1);
    expect((await target.run(stepContext(step({ action: 'check_tag', name: 'v9' })))).exit_code).toBe(0);
    expect(written).toEqual([
      [PROJECT, 'workspace', { branch: 'main' }],
      [PROJECT, 'workspace', { tag: 'v1.2.0' }],
    ]);
  });

  it('read_file: one JSON field of a branch (the release version) or a one-line file as output value', async () => {
    git.files.set('app', new Map([['package.json', '{"name":"vm","version":"0.5.1","engines":{"node":">=22"}}\n']]));
    const ctx = stepContext(step({ action: 'read_file', ref: 'develop', path: 'package.json', field: 'version' }));
    const res = await target.run(ctx);
    expect(res.exit_code).toBe(0);
    expect(res.output).toMatch(/^value=0\.5\.1\nblob=[0-9a-f]{40}\n$/);
    expect(ctx.logged()).toContain('package.json version of develop in workspace on github-hq: 0.5.1');
    const nested = step({ action: 'read_file', ref: 'develop', path: 'package.json', field: 'engines.node' });
    expect((await target.run(stepContext(nested))).output).toMatch(/^value=>=22\n/);
    git.files.get('app')!.set('VERSION', '1.2.3\n');
    expect((await target.run(stepContext(step({ action: 'read_file', ref: 'main', path: 'VERSION' })))).output).toMatch(
      /^value=1\.2\.3\n/,
    );
    const fail = async (path: string, field?: string) =>
      (await target.run(stepContext(step({ action: 'read_file', ref: 'develop', path, ...(field ? { field } : {}) }))))
        .error;
    expect(await fail('gone.json', 'version')).toBe('gone.json not found on develop in workspace');
    expect(await fail('package.json', 'nope')).toBe('package.json has no nope');
    expect(await fail('package.json', 'engines')).toBe('engines of package.json is no string, number or boolean');
    expect(await fail('package.json')).toBeUndefined(); // one line: the whole file
    git.files.get('app')!.set('two', 'a\nb');
    expect(await fail('two')).toBe('two is more than one line');
    expect(await fail('VERSION', 'version')).toBe('VERSION is not valid JSON');
    expect(fileValue('{"v":""}', { path: 'p', field: 'v' })).toEqual({ error: 'p v is empty' });
    expect(fileValue('{"v":3}', { path: 'p', field: 'v' })).toEqual({ value: '3' });
    expect(fileValue('x'.repeat(1001), { path: 'p' })).toEqual({ error: 'p is longer than 1000 characters' });
  });

  it('check_tag: passes while the tag is free, fails naming the commit once it exists', async () => {
    const ctx = stepContext(step({ action: 'check_tag', name: 'v{{steps.version.outputs.value}}' }), {
      outputs: { version: { value: '0.5.1' } },
    });
    expect(await target.run(ctx)).toEqual({ exit_code: 0, output: 'tag=v0.5.1\n' });
    git.tags.set('app:v0.5.1', MAIN);
    expect(await target.run(ctx)).toEqual({
      exit_code: 1,
      error: 'tag v0.5.1 exists already (at aaaaaaaaaaaa) in workspace',
    });
    expect((await target.dryRun(step({ action: 'check_tag', name: 'v0.5.1' }), pipeline))[0]).toMatchObject({
      status: 'error',
      detail: 'workspace on github-hq: tag v0.5.1 exists already (at aaaaaaaaaaaa)',
    });
    expect((await target.dryRun(step({ action: 'check_tag', name: 'v9' }), pipeline))[0]).toMatchObject({
      status: 'ok',
      detail: 'tag v9 is free in workspace on github-hq',
    });
    git.files.set('app', new Map([['package.json', '{"version":"0.5.1"}']]));
    const read = step({ action: 'read_file', ref: 'develop', path: 'package.json', field: 'version' });
    expect((await target.dryRun(read, pipeline))[0]).toMatchObject({
      status: 'ok',
      detail: 'package.json version of develop in workspace on github-hq now: 0.5.1',
    });
  });

  describe('set_version (VM-1479)', () => {
    const FILES = ['package.json', 'packages/cli/package.json', 'packages/shared/src/constants.ts'];
    const seed = (root = '0.5.0', cli = root, constant = root) =>
      git.files.set(
        'app',
        new Map([
          ['package.json', `{\n  "name": "vibemachine",\n  "version": "${root}",\n  "private": true\n}\n`],
          [
            'packages/cli/package.json',
            `{\n  "name": "@vibem/cli",\n  "version": "${cli}",\n  "dependencies": { "x": "1.0.0" }\n}\n`,
          ],
          [
            'packages/shared/src/constants.ts',
            `/** The version. */\nexport const VERSION = '${constant}';\nexport const PROTOCOL_VERSION = 45;\n`,
          ],
        ]),
      );
    const bump = (over: Record<string, unknown> = {}) =>
      step({
        action: 'set_version',
        ref: 'develop',
        version: '{{steps.version.outputs.value}}',
        bump: 'patch',
        files: FILES,
        ...over,
      });
    const released = (v: string) => ({ outputs: { version: { value: v } } });

    it('the release moves develop to the next patch of the version it tagged, in one commit of every file', async () => {
      seed('0.5.0');
      const ctx = stepContext(bump(), released('0.5.0'));
      const res = await target.run(ctx);
      expect(res.exit_code).toBe(0);
      expect(res.output).toMatch(/^version=0\.5\.1\nprevious=0\.5\.0\nsha=fake\d+\nchanged=true\n$/);
      const files = git.files.get('app')!;
      expect(files.get('package.json')).toBe(
        '{\n  "name": "vibemachine",\n  "version": "0.5.1",\n  "private": true\n}\n',
      );
      expect(files.get('packages/cli/package.json')).toContain(
        '"version": "0.5.1",\n  "dependencies": { "x": "1.0.0" }',
      );
      expect(files.get('packages/shared/src/constants.ts')).toContain(
        "export const VERSION = '0.5.1';\nexport const PROTOCOL_VERSION = 45;",
      );
      const commits = git.commits.get('app')!;
      expect(commits).toHaveLength(1);
      expect(commits[0]).toMatchObject({ message: 'chore(release): version 0.5.1', changed: FILES });
      expect(ctx.logged()).toContain('setting develop from 0.5.0 to 0.5.1 in workspace on github-hq');
      // Run again (a rerun of the step): develop is past 0.5.0 already, nothing written.
      const again = await target.run(stepContext(bump(), released('0.5.0')));
      expect(again).toEqual({ exit_code: 0, output: 'version=0.5.1\nprevious=0.5.1\nsha=\nchanged=false\n' });
      expect(git.commits.get('app')).toHaveLength(1);
    });

    it('a develop that is ahead already (a minor bump before the release) stays; an rc moves to its release', async () => {
      seed('0.6.0');
      const res = await target.run(stepContext(bump(), released('0.5.1')));
      expect(res.output).toBe('version=0.6.0\nprevious=0.6.0\nsha=\nchanged=false\n');
      expect(git.commits.get('app')).toBeUndefined();
      expect(targetVersion('0.6.0-rc.1', '0.6.0-rc.1', 'patch')).toEqual({ to: '0.6.0' });
      expect(targetVersion('0.5.0', '0.5.0', 'patch')).toEqual({ to: '0.5.1' });
      expect(targetVersion('0.5.2', '0.5.1', 'patch')).toMatchObject({ skip: expect.stringContaining('0.5.2') });
    });

    it('set-version: exactly the given version, refused unless higher; an invalid one fails before reading', async () => {
      seed('0.5.1');
      const set = (v: string) =>
        stepContext(
          step({
            action: 'set_version',
            ref: 'develop',
            version: '{{vars.version}}',
            files: FILES,
            message: 'chore(release): set version {{vars.version}} (VM-1479)',
          }),
          { env: { version: v } },
        );
      expect((await target.run(set('0.5.1'))).error).toBe(
        '0.5.1 is not higher than the current version 0.5.1: nothing written',
      );
      expect((await target.run(set('0.4.9'))).error).toBe(
        '0.4.9 is not higher than the current version 0.5.1: nothing written',
      );
      await expect(target.run(set('0.6'))).rejects.toThrow('version "0.6" is not a version X.Y.Z');
      expect(git.commits.get('app')).toBeUndefined();
      const ok = await target.run(set('0.6.0'));
      expect(ok.output).toMatch(/^version=0\.6\.0\nprevious=0\.5\.1\n/);
      expect(git.commits.get('app')![0]!.message).toBe('chore(release): set version 0.6.0 (VM-1479)');
    });

    it('files out of step fail the step and nothing is written; dry runs say what would happen', async () => {
      seed('0.5.0', '0.4.0');
      expect((await target.run(stepContext(bump(), released('0.5.0')))).error).toBe(
        'files out of step with 0.5.0, nothing written: packages/cli/package.json is 0.4.0',
      );
      expect(git.commits.get('app')).toBeUndefined();
      expect(versionEdit('a.ts', 'const X = 1;', '0.5.0', '0.5.1')).toEqual({ error: "a.ts has no VERSION = '…'" });
      expect(versionEdit('a.json', '{}', '0.5.0', '0.5.1')).toEqual({ error: 'a.json has no "version"' });
      seed('0.5.0');
      expect((await target.dryRun(bump(), pipeline))[0]).toMatchObject({
        status: 'ok',
        detail:
          'develop in workspace on github-hq is 0.5.0 now; would set the patch after {{steps.version.outputs.value}} in 3 files',
      });
      expect((await target.dryRun(bump({ version: '0.5.0' }), pipeline))[0]).toMatchObject({
        status: 'ok',
        detail: 'would set develop from 0.5.0 to 0.5.1 in 3 files in workspace on github-hq (one commit)',
      });
      expect((await target.dryRun(bump({ version: '0.4.0' }), pipeline))[0]?.detail).toContain('is 0.5.0 already');
      expect((await target.dryRun(bump({ files: ['nope.json'] }), pipeline))[0]).toMatchObject({
        status: 'error',
        detail: 'workspace on github-hq: nope.json not found on develop',
      });
    });
  });

  it('placeholders are filled from vars and earlier outputs; a filled value that is no ref fails', async () => {
    const ctx = stepContext(step({ action: 'tag', name: '{{steps.version.outputs.tag}}', ref: '{{vars.BRANCH}}' }), {
      env: { BRANCH: 'main' },
      outputs: { version: { tag: 'v3.0.0' } },
    });
    expect(await target.run(ctx)).toEqual({ exit_code: 0, output: `tag=v3.0.0\nsha=${MAIN}\n` });
    const bad = stepContext(step({ action: 'tag', name: '{{vars.TAG}}', ref: 'main' }), { env: { TAG: 'v1 --force' } });
    await expect(target.run(bad)).rejects.toThrow(/name "v1 --force" is not a valid branch, tag or commit/);
  });

  it('check_ci: green passes with the sha; failing and running checks fail the step by name', async () => {
    git.checks.set(`app:${MAIN}`, [
      { name: 'gate', state: 'success', url: null, description: '' },
      { name: 'images', state: 'success', url: 'https://ci.example.com/1', description: '' },
    ]);
    const ok = stepContext(step({ action: 'check_ci', ref: 'main' }));
    expect(await target.run(ok)).toEqual({ exit_code: 0, output: `sha=${MAIN}\n` });
    expect(ok.logged()).toContain('2 checks green');
    git.checks.set(`app:${MAIN}`, [
      { name: 'gate', state: 'failure', url: null, description: 'exit 1' },
      { name: 'e2e', state: 'pending', url: null, description: '' },
      { name: 'docs', state: 'success', url: null, description: '' },
    ]);
    expect(await target.run(stepContext(step({ action: 'check_ci', ref: MAIN.slice(0, 12) })))).toEqual({
      exit_code: 1,
      error: 'CI of aaaaaaaaaaaa (aaaaaaaaaaaa) is not green: failing: gate; still running: e2e',
    });
    expect(await target.run(stepContext(step({ action: 'check_ci', ref: 'gone' })))).toEqual({
      exit_code: 1,
      error: 'ref gone not found in workspace',
    });
    expect(verdict([])).toEqual({ ok: true, text: 'no checks reported' });
    // `check` (VM-1388): only the named check counts; a commit without it is not green.
    git.checks.set(`app:${DEV}`, [
      { name: 'Nightly gate', state: 'success', url: null, description: '' },
      { name: 'Images', state: 'failure', url: null, description: '' },
    ]);
    const gate = step({ action: 'check_ci', ref: 'develop', check: 'Nightly gate' });
    expect(await target.run(stepContext(gate))).toEqual({ exit_code: 0, output: `sha=${DEV}\n` });
    expect((await target.run(stepContext(step({ action: 'check_ci', ref: 'develop' })))).exit_code).toBe(1);
    git.checks.set(`app:${DEV}`, [{ name: 'CI', state: 'success', url: null, description: '' }]);
    expect(await target.run(stepContext(gate))).toEqual({
      exit_code: 1,
      error: 'CI of develop (dddddddddddd) is not green: no check named Nightly gate',
    });
    expect(verdict([], 'x')).toEqual({ ok: false, text: 'no check named x' });
  });

  it('run_ci: starts the workflow on the branch with its inputs, outputs the run; a host without CI fails clearly (VM-1563)', async () => {
    const st = step({ action: 'run_ci', workflow: 'nightly.yml', ref: 'develop', inputs: { fallback: 'true' } });
    const ctx = stepContext(st);
    const res = await target.run(ctx);
    expect(res.exit_code).toBe(0);
    expect(res.output).toMatch(/^run_id=1000\nurl=https:\/\/forge\.example\.com\/[^\n]+\/actions\/runs\/1000\n$/);
    expect(git.dispatched).toEqual([
      { repo: 'app', workflow: 'nightly.yml', ref: 'develop', inputs: { fallback: 'true' } },
    ]);
    expect(ctx.logged()).toContain('started nightly.yml on develop in ');
    expect((await target.dryRun(st, pipeline))[0]).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining('would start nightly.yml on develop'),
    });
    (git as { dispatchWorkflow?: unknown }).dispatchWorkflow = undefined;
    expect(await target.run(stepContext(st))).toEqual({ exit_code: 1, error: 'github-hq cannot start CI workflows' });
  });

  it('run_ci: inputs are filled from vars and earlier steps, a missing output starts nothing; the dry run lists them (VM-2318)', async () => {
    const inputs = {
      version: 'v{{steps.version.outputs.value}}',
      env: '{{vars.ENV}}',
      note: '{{steps.version.outputs.note}}',
      force: 'true',
    };
    const st = step({ action: 'run_ci', workflow: 'deploy.yml', ref: 'main', inputs });
    const outputs = { version: { value: '1.4.0', note: '' } };
    expect(await target.run(stepContext(st, { env: { ENV: 'prod' }, outputs }))).toMatchObject({ exit_code: 0 });
    expect(git.dispatched.map((d) => d.inputs)).toEqual([{ version: 'v1.4.0', env: 'prod', note: '', force: 'true' }]);
    await expect(
      target.run(stepContext(st, { env: { ENV: 'prod' }, outputs: { version: { value: '1.4.0' } } })),
    ).rejects.toThrow('placeholder {{steps.version.outputs.note}} has no value in this run');
    expect(git.dispatched).toHaveLength(1);
    expect((await target.dryRun(st, pipeline))[0]).toEqual({
      check: 'git',
      status: 'ok',
      detail:
        'would start deploy.yml on main in workspace on github-hq with version="v{{steps.version.outputs.value}}", ' +
        'env="{{vars.ENV}}", note="{{steps.version.outputs.note}}", force="true"',
    });
  });

  it('check_ci: check is filled too; the dry run does not look a placeholder up (VM-2318)', async () => {
    git.checks.set(`app:${MAIN}`, [
      { name: 'Nightly gate', state: 'success', url: null, description: '' },
      { name: 'Images', state: 'failure', url: null, description: '' },
    ]);
    const st = step({ action: 'check_ci', ref: 'main', check: '{{vars.GATE}}' });
    expect(await target.run(stepContext(st, { env: { GATE: 'Nightly gate' } }))).toEqual({
      exit_code: 0,
      output: `sha=${MAIN}\n`,
    });
    expect((await target.dryRun(st, pipeline))[0]).toEqual({
      check: 'git',
      status: 'ok',
      detail: 'would check CI of main in workspace on github-hq [{{vars.GATE}}]',
    });
  });

  describe('wait_ci (VM-1846)', () => {
    const ciRun = (over: Partial<CiRunInfo>): CiRunInfo => ({
      id: '77',
      workflow: 'Images',
      path: '.github/workflows/images.yml',
      title: 'Merge',
      branch: 'main',
      sha: MAIN,
      event: 'push',
      status: 'in_progress',
      conclusion: null,
      url: 'https://forge.example.com/acme/app/actions/runs/77',
      created_at: '2026-12-13T07:00:00Z',
      started_at: null,
      updated_at: '2026-12-13T07:00:00Z',
      duration_s: null,
      attempt: 1,
      failed_jobs: [],
      ...over,
    });
    let sleeps: number;
    let onSleep: (n: number) => void;
    const waiting = () =>
      new GitTarget(
        options({
          pollMs: 5,
          sleep: async () => {
            onSleep(++sleeps);
          },
        }),
      );
    beforeEach(() => {
      sleeps = 0;
      onSleep = () => {};
    });

    it('waits for the run run_ci started until it completes; outputs the run and the tags at its commit', async () => {
      git.ciRunList.set('app', [ciRun({ id: '1000', workflow: 'Nightly', path: '.github/workflows/nightly.yml' })]);
      git.tags.set('app:0.5.1-nightly.20261213', MAIN);
      git.tags.set('app:v0.5.0', DEV);
      onSleep = (n) => {
        if (n === 2) Object.assign(git.ciRunList.get('app')![0]!, { status: 'completed', conclusion: 'success' });
      };
      const st = step({
        action: 'wait_ci',
        workflow: 'nightly.yml',
        ref: 'develop',
        run_id: '{{steps.nightly.outputs.run_id}}',
      });
      const ctx = stepContext(st, { outputs: { nightly: { run_id: '1000' } } });
      const res = await waiting().run(ctx);
      expect(res).toEqual({
        exit_code: 0,
        output: `run_id=1000\nconclusion=success\nurl=https://forge.example.com/acme/app/actions/runs/77\nsha=${MAIN}\ntags=0.5.1-nightly.20261213\nrelease=\n`,
      });
      expect(sleeps).toBe(2);
      // Each state is logged once.
      expect(ctx.logged()).toBe(
        'waiting for run 1000 of nightly.yml in workspace on github-hq\n' +
          `nightly.yml run 1000 (${MAIN.slice(0, 12)}): in_progress https://forge.example.com/acme/app/actions/runs/77\n` +
          `nightly.yml run 1000 (${MAIN.slice(0, 12)}): completed https://forge.example.com/acme/app/actions/runs/77\n` +
          `tags at ${MAIN.slice(0, 12)}: 0.5.1-nightly.20261213\n` +
          'no release of 0.5.1-nightly.20261213\n',
      );
      expect((await target.dryRun(st, pipeline))[0]).toEqual({
        check: 'git',
        status: 'ok',
        detail: 'would wait for run {{steps.nightly.outputs.run_id}} of nightly.yml in workspace on github-hq',
      });
    });

    it('a run that does not end green fails with its URL and failed jobs; an unknown run fails at once', async () => {
      git.ciRunList.set('app', [ciRun({ status: 'completed', conclusion: 'failure', failed_jobs: ['Gate', 'e2e'] })]);
      const st = step({ action: 'wait_ci', workflow: 'images.yml', ref: 'main', run_id: '77' });
      expect(await waiting().run(stepContext(st))).toEqual({
        exit_code: 1,
        error:
          'images.yml run 77 ended failure (failed: Gate, e2e): https://forge.example.com/acme/app/actions/runs/77',
      });
      expect(await waiting().run(stepContext(step({ ...st.target.git, run_id: '78' })))).toEqual({
        exit_code: 1,
        error: 'run 78 of images.yml not found in workspace',
      });
      // A placeholder that fills empty (run_ci did not name its run) or with no number fails the step clearly.
      const empty = step({ ...st.target.git, run_id: '{{steps.nightly.outputs.run_id}}' });
      await expect(waiting().run(stepContext(empty, { outputs: { nightly: { run_id: '' } } }))).rejects.toThrow(
        'run_id is empty after its placeholders were filled',
      );
    });

    it('with sha: waits until a run of that commit is listed (the push run appears late), then until it ends', async () => {
      const other = ciRun({ id: '70', sha: DEV, status: 'completed', conclusion: 'success' });
      git.ciRunList.set('app', [other]);
      onSleep = (n) => {
        if (n === 2) git.ciRunList.set('app', [ciRun({}), other]);
        if (n === 3) Object.assign(git.ciRunList.get('app')![0]!, { status: 'completed', conclusion: 'success' });
      };
      const st = step({ action: 'wait_ci', workflow: 'images.yml', ref: 'main', sha: '{{steps.promote.outputs.sha}}' });
      const ctx = stepContext(st, { outputs: { promote: { sha: MAIN } } });
      const res = await waiting().run(ctx);
      expect(res.exit_code).toBe(0);
      expect(res.output).toContain('run_id=77\n');
      expect(res.output).toContain('tags=\n');
      expect(ctx.logged()).toContain(
        `waiting for the newest images.yml run on main of ${MAIN.slice(0, 12)} in workspace`,
      );
      expect(ctx.logged()).toContain('no run listed yet\n');
      expect(sleeps).toBe(3);
    });

    it('a tag run (VM-3119): outputs the address of its release; one that cannot be read fails nothing', async () => {
      git.ciRunList.set('app', [ciRun({ branch: 'v1.0.0', status: 'completed', conclusion: 'success' })]);
      git.tags.set('app:v1.0.0', MAIN);
      git.tags.set('app:v1', MAIN);
      git.releases.set('app:v1.0.0', 'https://forge.example.com/acme/app/releases/v1.0.0');
      const st = step({ action: 'wait_ci', workflow: 'images.yml', ref: 'v1.0.0', sha: MAIN });
      const ctx = stepContext(st);
      const res = await waiting().run(ctx);
      expect(res.output).toContain('release=https://forge.example.com/acme/app/releases/v1.0.0\n');
      expect(ctx.logged()).toContain('release v1.0.0: https://forge.example.com/acme/app/releases/v1.0.0');
      git.releaseUrl = async () => {
        throw new GitProviderError('unauthorized', 'no access with s3cret');
      };
      const refused = stepContext(st);
      expect(await waiting().run(refused)).toMatchObject({
        exit_code: 0,
        output: expect.stringMatching(/release=\n$/),
      });
      expect(refused.logged()).toContain('the release of v1.0.0 could not be read: no access with ***');
    });

    it('a host outage is asked again; other errors and a host without CI runs fail; an abort stops the wait', async () => {
      git.ciRunList.set('app', [ciRun({ status: 'completed', conclusion: 'success' })]);
      git.failWith = new GitProviderError('unavailable', 'GitHub 502 s3cret');
      onSleep = (n) => {
        if (n === 3) git.failWith = undefined;
      };
      const st = step({ action: 'wait_ci', workflow: 'images.yml', ref: 'main' });
      const ctx = stepContext(st);
      expect((await waiting().run(ctx)).exit_code).toBe(0);
      expect(ctx.logged()).toContain(`GitHub 502 *** (asking again, 3 of ${WAIT_ERRORS_MAX})`);
      git.failWith = new GitProviderError('unavailable', 'GitHub 502');
      onSleep = () => {};
      sleeps = 0;
      expect(await waiting().run(stepContext(st))).toEqual({ exit_code: 1, error: 'GitHub 502' });
      expect(sleeps).toBe(WAIT_ERRORS_MAX - 1);
      git.failWith = new GitProviderError('unauthorized', 'Actions: Read missing');
      expect(await waiting().run(stepContext(st))).toEqual({ exit_code: 1, error: 'Actions: Read missing' });
      git.failWith = undefined;
      // Still running when the step's timeout aborts it: the executor words the timeout.
      git.ciRunList.set('app', [ciRun({})]);
      const aborted = stepContext(st);
      sleeps = 0;
      onSleep = (n) => {
        if (n === 2) aborted.abort('timeout');
      };
      expect(await waiting().run(aborted)).toEqual({ exit_code: 1, error: 'stopped while waiting' });
      (git as { ciRun?: unknown }).ciRun = undefined;
      expect(await waiting().run(stepContext(st))).toEqual({ exit_code: 1, error: 'github-hq cannot read CI runs' });
    });
  });

  it('provider errors are scrubbed of the credential; a provider without the method fails clearly', async () => {
    git.failWith = new GitProviderError('unavailable', 'token s3cret refused');
    const res = await target.run(stepContext(step({ action: 'check_ci', ref: 'main' })));
    expect(res).toEqual({ exit_code: 1, error: 'token *** refused' });
    git.failWith = undefined;
    // A provider that cannot tag (GitLab and Bitbucket so far).
    Object.defineProperty(git, 'createTag', { value: undefined });
    const noTags = new GitTarget(
      options({ resolve: async () => ({ integration: 'gl', repo: 'app', label: 'app', git, scrub: (t) => t }) }),
    );
    expect(await noTags.run(stepContext(step({ action: 'tag', name: 'v1', ref: 'main' })))).toEqual({
      exit_code: 1,
      error: 'gl cannot create tags',
    });
  });

  it('validate refuses global pipelines; the dry-run says what would happen without changing anything', async () => {
    expect(target.validate(step({ action: 'check_ci', ref: 'main' }), { ...pipeline, project_id: null })).toEqual([
      "step release: git steps act on a project's repos: global pipelines have none",
    ]);
    const merge = await target.dryRun(step({ action: 'merge', from: 'develop', into: 'main' }), pipeline);
    expect(merge).toEqual([
      {
        check: 'git',
        status: 'ok',
        detail: `would merge develop (dddddddddddd) into main (aaaaaaaaaaaa) in workspace on github-hq with a merge commit, never forced`,
      },
    ]);
    const pinned = step({ action: 'merge', from: 'develop', into: 'main', fast_forward: true, expect: 'dddddddd' });
    expect((await target.dryRun(pinned, pipeline))[0]!.detail).toBe(
      'would merge develop (dddddddddddd) into main (aaaaaaaaaaaa) in workspace on github-hq exactly at dddddddd, fast-forward where possible, else a merge commit, never forced',
    );
    expect((await target.dryRun(step({ action: 'merge', from: 'nope', into: 'main' }), pipeline))[0]).toMatchObject({
      status: 'error',
      detail: 'workspace on github-hq: branch nope not found',
    });
    git.tags.set('app:v1', MAIN);
    expect((await target.dryRun(step({ action: 'tag', name: 'v1', ref: 'main' }), pipeline))[0]).toMatchObject({
      status: 'error',
      detail: 'workspace on github-hq: tag v1 exists already (at aaaaaaaaaaaa)',
    });
    expect((await target.dryRun(step({ action: 'tag', name: '{{vars.T}}', ref: 'main' }), pipeline))[0]).toMatchObject({
      status: 'ok',
      detail: 'would tag main (aaaaaaaaaaaa) as {{vars.T}} in workspace on github-hq',
    });
    git.checks.set(`app:${MAIN}`, [{ name: 'gate', state: 'pending', url: null, description: '' }]);
    expect((await target.dryRun(step({ action: 'check_ci', ref: 'main' }), pipeline))[0]).toMatchObject({
      status: 'warn',
      detail: 'CI of main (aaaaaaaaaaaa) in workspace on github-hq now: still running: gate',
    });
    const refused = new GitTarget(
      options({
        resolve: async () => {
          throw new Error('integration github-hq is not usable by this project');
        },
      }),
    );
    expect(await refused.dryRun(step({ action: 'check_ci', ref: 'main' }), pipeline)).toEqual([
      { check: 'git', status: 'error', detail: 'integration github-hq is not usable by this project' },
    ]);
    expect(git.merges).toEqual([]);
    expect(git.tagged).toEqual([]);
  });

  it('the schema takes each action with its own fields only', () => {
    const parse = (git: Record<string, unknown>) =>
      PipelineStepSchema.safeParse({ name: 'release', target: { git } }).error?.issues.map((i) => i.message) ?? [];
    expect(parse({ action: 'merge', from: 'develop', into: 'main' })).toEqual([]);
    expect(parse({ action: 'merge', from: 'develop' })).toEqual(['git merge needs into']);
    expect(parse({ action: 'tag', name: 'v1', ref: 'main', from: 'x' })).toEqual(['git tag takes no from']);
    expect(parse({ action: 'check_ci', ref: 'main', message: 'x' })).toEqual(['git check_ci takes no message']);
    expect(parse({ action: 'tag', name: '{{steps.v.outputs.tag}}', ref: 'main' })).toEqual([]);
    expect(parse({ action: 'tag', name: '-f', ref: 'main' })).toHaveLength(1);
    expect(parse({ action: 'merge', from: 'a..b', into: 'main' })).toHaveLength(1);
    expect(parse({ action: 'read_file', ref: 'develop', path: 'package.json', field: 'version' })).toEqual([]);
    expect(parse({ action: 'read_file', ref: 'develop' })).toEqual(['git read_file needs path']);
    expect(parse({ action: 'read_file', ref: 'd', path: '../etc/passwd' })).toEqual([
      'expected a repo-relative file path',
    ]);
    expect(parse({ action: 'read_file', ref: 'd', path: 'p', field: 'a b' })).toHaveLength(1);
    expect(parse({ action: 'check_tag', name: 'v1' })).toEqual([]);
    expect(parse({ action: 'check_tag', name: 'v1', ref: 'main' })).toEqual(['git check_tag takes no ref']);
    expect(parse({ action: 'merge', from: 'a', into: 'b', path: 'x' })).toEqual(['git merge takes no path']);
    expect(
      parse({ action: 'merge', from: 'a', into: 'b', fast_forward: true, expect: '{{steps.g.outputs.sha}}' }),
    ).toEqual([]);
    expect(parse({ action: 'check_ci', ref: 'develop', check: 'Nightly gate' })).toEqual([]);
    expect(parse({ action: 'merge', from: 'a', into: 'b', check: 'x' })).toEqual(['git merge takes no check']);
    expect(parse({ action: 'check_ci', ref: 'main', fast_forward: true })).toEqual([
      'git check_ci takes no fast_forward',
    ]);
    expect(parse({ action: 'tag', name: 'v1', ref: 'main', expect: 'abc' })).toEqual(['git tag takes no expect']);
    // VM-1405: search only on check_ci, with check, 1–100.
    expect(parse({ action: 'check_ci', ref: 'develop', check: 'Nightly gate', search: 50 })).toEqual([]);
    expect(parse({ action: 'check_ci', ref: 'develop', search: 50 })).toEqual(['git check_ci with search needs check']);
    expect(parse({ action: 'merge', from: 'a', into: 'b', search: 5 })).toEqual(['git merge takes no search']);
    expect(parse({ action: 'check_ci', ref: 'develop', check: 'g', search: 101 })).toHaveLength(1);
    // VM-1563: run_ci needs workflow and ref; workflow and inputs only there.
    expect(parse({ action: 'run_ci', workflow: 'nightly.yml', ref: 'develop', inputs: { fallback: 'true' } })).toEqual(
      [],
    );
    expect(parse({ action: 'run_ci', ref: 'develop' })).toEqual(['git run_ci needs workflow']);
    expect(parse({ action: 'run_ci', workflow: '../x.yml', ref: 'develop' })).toHaveLength(1);
    expect(parse({ action: 'check_ci', ref: 'develop', workflow: 'nightly.yml' })).toEqual([
      'git check_ci takes no workflow',
    ]);
    expect(parse({ action: 'run_ci', workflow: 'n.yml', ref: 'd', check: 'x' })).toEqual(['git run_ci takes no check']);
    // VM-1846: wait_ci needs workflow and ref; run_id and sha only there, digits / a sha or placeholders.
    const wait = { action: 'wait_ci', workflow: 'images.yml', ref: 'main' };
    expect(parse({ ...wait, run_id: '{{steps.nightly.outputs.run_id}}' })).toEqual([]);
    expect(parse({ ...wait, run_id: '123', sha: 'abc1234' })).toEqual([]);
    expect(parse({ ...wait, run_id: 'abc' })).toEqual(['expected a run id (digits) or a placeholder']);
    expect(parse({ ...wait, sha: 'main' })).toEqual(['expected a commit sha or a placeholder']);
    expect(parse({ ...wait, inputs: { a: 'b' } })).toEqual(['git wait_ci takes no inputs']);
    expect(parse({ action: 'wait_ci', ref: 'main' })).toEqual(['git wait_ci needs workflow']);
    expect(parse({ action: 'run_ci', workflow: 'n.yml', ref: 'd', run_id: '1' })).toEqual([
      'git run_ci takes no run_id',
    ]);
    expect(parse({ action: 'check_ci', ref: 'main', sha: 'abc1234' })).toEqual(['git check_ci takes no sha']);
    // VM-1563: on_not_green only on check_ci.
    expect(parse({ action: 'check_ci', ref: 'develop', check: 'g', search: 5, on_not_green: 'end_run' })).toEqual([]);
    expect(parse({ action: 'merge', from: 'a', into: 'b', on_not_green: 'end_run' })).toEqual([
      'git merge takes no on_not_green',
    ]);
    expect(parse({ action: 'check_ci', ref: 'develop', on_not_green: 'skip' })).toHaveLength(1);
    // VM-1479: set_version needs ref, version and files; versions or placeholders only.
    const sv = { action: 'set_version', ref: 'develop', files: ['package.json'] };
    expect(parse({ ...sv, version: '{{vars.version}}' })).toEqual([]);
    expect(parse({ ...sv, version: '0.6.0', bump: 'patch', message: 'chore: x' })).toEqual([]);
    expect(parse({ ...sv, version: 'latest' })).toEqual(['expected a version X.Y.Z or a placeholder']);
    expect(parse({ action: 'set_version', ref: 'develop', version: '1.0.0' })).toEqual(['git set_version needs files']);
    expect(parse({ ...sv, version: '1.0.0', bump: 'minor' })).toHaveLength(1);
    expect(parse({ ...sv, version: '1.0.0', files: ['../x'] })).toEqual(['expected a repo-relative file path']);
    expect(parse({ ...sv, version: '1.0.0', path: 'x' })).toEqual(['git set_version takes no path']);
    expect(parse({ action: 'tag', name: 'v1', ref: 'main', files: ['a'] })).toEqual(['git tag takes no files']);
    expect(parse({ action: 'check_ci', ref: 'main', version: '1.0.0' })).toEqual(['git check_ci takes no version']);
  });
});
