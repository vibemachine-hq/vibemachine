/**
 * VM-2222: a pipeline `git` step's `run_ci` sends its `inputs` as written: `{{vars.X}}` and
 * `{{steps.s.outputs.k}}` in them are never filled, so the CI workflow runs with the literal text and the step is green.
 * Placeholders of `inputs`, `expect`, `version`, `run_id` and `sha` are not checked at save either.
 * Expected: SPEC §17.45.2 (git): "The fields take placeholders (`{{vars.X}}`, `{{steps.s.outputs.k}}`), checked at save
 * and filled at run time"; §17.45.1: validation rejects "placeholders that name no earlier step".
 */
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pino } from '../../../../packages/master/node_modules/pino/pino.js';
import { buildApp } from '../../../../packages/master/src/app.js';
import { TokenService } from '../../../../packages/master/src/auth/tokens.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { loadEnv } from '../../../../packages/master/src/env.js';
import { GitTarget } from '../../../../packages/master/src/pipelines/targets/git.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { stepContext } from '../../../../packages/master/test/pipeline-step-context.js';

type Git = Record<string, unknown>;

describe('run_ci inputs with placeholders', () => {
  /** The inputs the CI host gets for `inputs`; the step runs after `version`, whose output is 1.4.0. */
  async function sent(inputs: Record<string, string>, ref = 'main') {
    const calls: { ref: string; inputs?: Record<string, string> }[] = [];
    const target = new GitTarget({
      resolve: async () => ({
        integration: 'hub',
        repo: 'app',
        label: 'app',
        git: {
          dispatchWorkflow: async (_repo: string, o: { ref: string; inputs?: Record<string, string> }) => {
            calls.push(o);
            return { run: { id: '7', url: 'https://ci.example.com/7' }, runs_url: 'https://ci.example.com' };
          },
        } as never,
        scrub: (t) => t,
      }),
    });
    const step = { name: 'deploy', target: { git: { action: 'run_ci', workflow: 'deploy.yml', ref, inputs } } };
    const ctx = stepContext(step as never, { outputs: { version: { value: '1.4.0', branch: 'main' } } });
    expect(await target.run(ctx)).toMatchObject({ exit_code: 0 });
    return calls[0]!;
  }

  it('control: plain inputs arrive, and `ref` is filled from an earlier step', async () => {
    expect(await sent({ force: 'true' }, '{{steps.version.outputs.branch}}')).toEqual({
      workflow: 'deploy.yml',
      ref: 'main',
      inputs: { force: 'true' },
    });
  });

  it('inputs are filled from an earlier step', async () => {
    const call = await sent({ version: '{{steps.version.outputs.value}}' });
    expect(call.inputs).toEqual({ version: '1.4.0' });
  });
});

describe('placeholders of a git step are checked at save', () => {
  let db: MasterDatabase;
  let app: FastifyInstance;
  let owner: string;

  beforeEach(async () => {
    db = memoryDb();
    const tokens = new TokenService({ repos: db.repos });
    owner = tokens.create({ scope: 'owner' }).secret;
    const env = loadEnv({ VIBEM_ROLE: 'master' });
    app = await buildApp({ env, logger: pino({ level: 'silent' }), db, tokens });
    const p = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    db.repos.repos.create({ project_id: p.id, name: 'app', role: 'code', remote: 'https://gitea.example.com/a/app.git' });
  });
  afterEach(async () => {
    await app.close();
    db.close();
  });

  const save = async (git: Git) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/pipelines',
      headers: { authorization: `Bearer ${owner}` },
      payload: { project: 'shop', name: 'release', steps: [{ name: 'go', target: { git } }] },
    });
    return { status: res.statusCode, names: res.body.includes('names no earlier step') };
  };
  const REFUSED = { status: 400, names: true };

  it('control: a ref that names no earlier step is refused', async () => {
    expect(await save({ action: 'tag', name: 'v1', ref: '{{steps.nope.outputs.sha}}' })).toEqual(REFUSED);
  });

  it.each([
    ['expect', { action: 'merge', from: 'develop', into: 'main', expect: '{{steps.nope.outputs.sha}}' }],
    ['run_id', { action: 'wait_ci', workflow: 'ci.yml', ref: 'main', run_id: '{{steps.nope.outputs.run_id}}' }],
    ['inputs', { action: 'run_ci', workflow: 'ci.yml', ref: 'main', inputs: { v: '{{steps.nope.outputs.v}}' } }],
  ] as [string, Git][])('%s that names no earlier step is refused', async (_field, git) => {
    expect(await save(git)).toEqual(REFUSED);
  });
});
