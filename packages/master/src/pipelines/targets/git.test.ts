/** The git pipeline target (task VM-1359) on the fake git provider: merge, tag, check_ci, placeholders, dry-run. */
import { PipelineStep as PipelineStepSchema, type PipelineStep } from '@vibem/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { stepContext } from '../../../test/pipeline-step-context.js';
import { FakeGitProvider } from '../../git/fake.js';
import { GitProviderError } from '../../git/provider.js';
import { GitTarget, verdict, type GitTargetOptions } from './git.js';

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
  });
});
