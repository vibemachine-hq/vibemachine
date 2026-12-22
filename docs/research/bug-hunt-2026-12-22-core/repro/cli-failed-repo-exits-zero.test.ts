// VM-2222: `vibem run push` exits 0 although the push of a repo failed (RunPushResult.repos[].status "error");
// `git webhooks install` and `registry test` do the same with a failed repo and a refused login.
// Expected: API.md "Exit codes: 0 ok, 1 error from the master or network". The sibling commands (`repo test`,
// `git provider test`, `task bulk`) exit 1 on a failed item.
import type { FetchLike } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';

const RUN = '01MAAAAAAAAAAAAAAAAAAAAAAA';

function master(routes: [RegExp, unknown][]): FetchLike {
  return ((url: string, init?: { method?: string }) => {
    const key = `${init?.method ?? 'GET'} ${new URL(url).pathname.replace('/api/v1', '')}`;
    const hit = routes.find(([re]) => re.test(key));
    const body = hit ? hit[1] : { error: { code: 'not_found', message: `no route ${key}` } };
    return Promise.resolve({
      ok: !!hit,
      status: hit ? 200 : 404,
      statusText: '',
      headers: new Headers(),
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  }) as unknown as FetchLike;
}
const env = { VIBEM_API: 'http://127.0.0.1:3119', VIBEM_TOKEN: 'fake', VIBEM_PROJECT: 'shop' }; // secret-scan: allow (fake)
const run = async (fetch: FetchLike, argv: string[]) => {
  const io = fakeIO({ env, fetch });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
};

const pushed = (status: string, error: string | null) => ({
  run_id: RUN,
  at: '2026-12-22T10:00:00.000Z',
  repos: [{ repo: 'web', branch: `vibem/run-${RUN}`, status, sha: null, commits: 0, error }],
});

describe('VM-2222 a failed item and the exit code', () => {
  it('control: run push exits 0 when every repo is pushed', async () => {
    const r = await run(master([[/^POST \/runs\/[^/]+\/push$/, pushed('up_to_date', null)]]), ['run', 'push', RUN]);
    expect(r.code, r.err).toBe(0);
  });
  it('run push exits 1 when the push of a repo failed', async () => {
    const r = await run(master([[/^POST \/runs\/[^/]+\/push$/, pushed('error', 'git push failed: 403 forbidden')]]), [
      'run',
      'push',
      RUN,
    ]);
    expect(r.out).toContain('web: error: git push failed');
    expect(r.code).toBe(1);
  });
  it('git webhooks install exits 1 when the webhook could not be installed', async () => {
    const r = await run(
      master([
        [
          /^POST \/projects\/shop\/git\/webhooks$/,
          { url: 'https://vibem.example.com/hook', repos: [{ repo: 'web', status: 'failed', message: '403 forbidden' }] },
        ],
      ]),
      ['git', 'webhooks', 'install'],
    );
    expect(r.out).toContain('web: failed');
    expect(r.code).toBe(1);
  });
  it('registry test exits 1 when the login was refused', async () => {
    const r = await run(
      master([
        [
          /^POST \/registry\/test$|^POST \/settings\/registry\/test$/,
          {
            ok: false,
            verdict: 'login_failed',
            steps: [{ step: 'login', status: 'failed', ms: 300, error: 'unauthorized' }],
            kind: 'registry',
            registry: 'registry.example.com',
            username: 'ci',
            source: 'platform',
            node_name: 'board',
            image: 'registry.example.com/vibem-test:1',
          },
        ],
      ]),
      ['registry', 'test'],
    );
    expect(r.out, r.err).toContain('login failed');
    expect(r.code).toBe(1);
  });
});
