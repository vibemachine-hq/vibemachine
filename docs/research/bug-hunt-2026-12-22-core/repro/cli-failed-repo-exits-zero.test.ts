// VM-2222: CLI commands that print a failure of what they were asked to do and still exit 0. `vibem run push` with a
// refused push (RunPushResult.repos[].status "error") is the worst: `vibem run push && …` goes on as if the work were
// saved. The same in: git webhooks install, git sync, registry test, registry cleanup --wait, node gc --apply,
// machine removal with --undo, project config-sync --now, system update check, admin db integrity.
// Expected: API.md "Exit codes: 0 ok, 1 error from the master or network"; the siblings `repo test`, `git provider
// test`, `task bulk`, `container prune --apply` and `doctor` exit 1 on a failed item.
import type { FetchLike } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';

const RUN = '01MAAAAAAAAAAAAAAAAAAAAAAA';
const NODE = '01MACCCCCCCCCCCCCCCCCCCCCC';
const JOB = '01MABBBBBBBBBBBBBBBBBBBBBB';

/** A master that answers by method and path (the first match). */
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
const run = async (routes: [RegExp, unknown][], argv: string[]) => {
  const io = fakeIO({ env, fetch: master(routes) });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
};

const PUSH = /^POST \/runs\/[^/]+\/push$/;
const pushed = (status: string, error: string | null) => ({
  run_id: RUN,
  at: '2026-12-22T10:00:00.000Z',
  repos: [{ repo: 'web', branch: `vibem/run-${RUN}`, status, sha: null, commits: 0, error }],
});

describe('VM-2222 run push: a refused push and the exit code', () => {
  it('control: exits 0 when every repo is pushed', async () => {
    const r = await run([[PUSH, pushed('up_to_date', null)]], ['run', 'push', RUN]);
    expect(r.code, r.err).toBe(0);
  });
  it('exits 1 when the push of a repo failed', async () => {
    const r = await run([[PUSH, pushed('error', 'git push failed: 403 forbidden')]], ['run', 'push', RUN]);
    expect(r.out).toContain('web: error: git push failed');
    expect(r.code).toBe(1);
  });
  it('exits 1 with --json too', async () => {
    const r = await run([[PUSH, pushed('error', 'git push failed: 403 forbidden')]], ['run', 'push', RUN, '--json']);
    expect(r.out).toContain('"status": "error"');
    expect(r.code).toBe(1);
  });
});

const job = (kind: string, result: unknown) => ({
  id: JOB,
  kind,
  status: 'succeeded',
  progress: { percent: 100, message: null },
  node_id: null,
  error: null,
  result,
});
const syncReport = {
  pull_requests: 0,
  issues: 0,
  comments: 0,
  merged: 0,
  closed: 0,
  tasks_created: 0,
  tasks_done: 0,
  tasks_reopened: 0,
  tasks_cancelled: 0,
  issues_closed: 0,
  issues_ignored: 0,
  issues_pending: 0,
  errors: ['web: the git server answered 401 unauthorized'],
};
const cleaned = {
  keep: 2,
  dry_run: false,
  // The job itself fails when nothing could be deleted (registry/cleanup.ts): one went, one did not.
  deleted: [{ repository: 'shop/web', digest: 'sha256:bb', tags: ['old'], created_at: null, size_bytes: 1000 }],
  failed: [{ repository: 'shop/web', digest: 'sha256:aa', error: '403 denied' }],
  freed_bytes: 1000,
  unsupported: false,
};

// [command line, what the master answers, the failure in the CLI's own words (null: the CLI does not even say it)]
const siblings: [string[], [RegExp, unknown][], string | null][] = [
  [
    ['git', 'webhooks', 'install'],
    [
      [
        /^POST \/projects\/shop\/git\/webhooks$/,
        { url: 'https://vibem.example.com/hook', repos: [{ repo: 'web', status: 'failed', message: '403 forbidden' }] },
      ],
    ],
    'web: failed',
  ],
  [['git', 'sync'], [[/^POST \/projects\/shop\/git\/sync$/, syncReport]], 'error: web: the git server answered 401'],
  [
    ['registry', 'test'],
    [
      [
        /^POST \/registry\/test$/,
        {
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
    ],
    'login failed',
  ],
  [
    ['registry', 'cleanup', '--wait'],
    [
      [/^POST \/registry\/cleanup$/, { job_id: JOB, job: job('registry.cleanup', cleaned) }],
      [/^GET \/jobs\//, job('registry.cleanup', cleaned)],
    ],
    null,
  ],
  [
    ['node', 'gc', 'board', '--apply'],
    [
      [
        /^POST \/nodes\/board\/gc$/,
        {
          node_id: NODE,
          node_name: 'board',
          dry_run: false,
          before_mb: 900,
          after_mb: 900,
          target_mb: 500,
          over_target: true,
          items: [{ step: 'old_run_image', target: 'x', label: 'run:old', freed_mb: 0, error: 'image is in use' }],
        },
      ],
    ],
    'error: image is in use',
  ],
  [
    ['probe', 'rm', 'deck', '--undo'],
    [
      [/^GET \/probes$/, { items: [{ id: NODE, name: 'deck' }], next_cursor: null }],
      [
        /^DELETE \/probes\//,
        {
          sessions_deleted: 1,
          rollback: [{ session_id: RUN, step_id: 's1', title: 'Firewall', ok: false, error: 'ufw: not found' }],
          uninstalled: false,
        },
      ],
    ],
    'the probe could NOT be uninstalled',
  ],
  [
    ['project', 'config-sync', 'shop', '--now'],
    [
      [
        /^POST \/projects\/shop\/config-sync$/,
        {
          project_id: RUN,
          enabled: true,
          path: '.vibemachine/project.yaml',
          repo: 'web',
          branch: 'main',
          status: 'error',
          error: 'the push was refused',
          item_id: null,
          git_sha: null,
          synced_at: null,
        },
      ],
    ],
    'problem: the push was refused',
  ],
  [
    ['system', 'update', 'check'],
    [
      [
        /^POST \/system\/update\/check$/,
        {
          current: { version: '0.5.0', commit: null, image: null, tag: null },
          channel: 'stable',
          check: true,
          interval_hours: 6,
          latest: null,
          available: false,
          skipped_version: null,
          skipped: false,
          checked_at: null,
          next_check_at: null,
          error: 'ghcr.io did not answer',
          how: { command: null },
        },
      ],
    ],
    'last check failed: ghcr.io did not answer',
  ],
  [
    ['admin', 'db', 'integrity'],
    [
      [
        /^GET \/admin\/db\/integrity$/,
        { ok: false, integrity: ['row 7 missing from index tasks_key'], foreign_keys: [] },
      ],
    ],
    'row 7 missing',
  ],
];

describe('VM-2222 the same in other commands', () => {
  for (const [argv, routes, text] of siblings) {
    it(`${argv.join(' ')} exits 1 when it failed`, async () => {
      const r = await run(routes, argv);
      if (text) expect(r.out, r.err).toContain(text);
      expect(r.err).not.toContain('not_found');
      expect(r.code, r.out).toBe(1);
    });
  }
});
