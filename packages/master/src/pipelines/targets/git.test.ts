/**
 * The git pipeline target (tasks VM-1359, VM-1361) on the fake git provider: merge, tag, check_ci, read_file,
 * check_tag, placeholders, dry-run.
 */
import { PipelineStep as PipelineStepSchema, type PipelineStep } from '@vibem/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { stepContext } from '../../../test/pipeline-step-context.js';
import { FakeGitProvider } from '../../git/fake.js';
import { GitProviderError } from '../../git/provider.js';
import { fileValue, GitTarget, verdict, type GitTargetOptions } from './git.js';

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
      error: 'no green Nightly gate on the last 2 commits of develop (newest eeeeeeeeeeee): nothing to promote',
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
  });
});
