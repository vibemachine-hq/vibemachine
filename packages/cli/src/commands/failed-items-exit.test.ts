// VM-2237: a command whose answer names a failed item exits 1 (API.md "Exit codes"), with --json as without it.
import type { FetchLike } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { main } from '../index.js';
import { fakeIO } from '../../test/io.js';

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

describe('run push: a refused push and the exit code (VM-2237)', () => {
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

// [command line, what the master answers, the failure in the CLI's own words]
const siblings: [string[], [RegExp, unknown][], string][] = [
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
    'failed  shop/web@sha256:aa  403 denied',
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
    ['node', 'gc', 'board', '--apply', '--leftovers', 'images,build-cache'],
    [
      [
        /^POST \/nodes\/board\/docker-leftovers$/,
        {
          node_id: NODE,
          node_name: 'board',
          dry_run: false,
          min_age_hours: 24,
          before_mb: 900,
          after_mb: 800,
          groups: [{ kind: 'images', count: 1, size_mb: 5, recent: 2, blocked: null, items: [] }],
          removed: [{ kind: 'images', count: 3, freed_mb: 100, failed: 1, error: 'image is in use' }],
        },
      ],
    ],
    '1 failed: image is in use',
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

describe('a failed item in the answer of other commands (VM-2237)', () => {
  for (const [argv, routes, text] of siblings) {
    it(`${argv.join(' ')} exits 1 when it failed, with --json too`, async () => {
      const r = await run(routes, argv);
      expect(r.out, r.err).toContain(text);
      expect(r.code, r.out).toBe(1);
      const json = await run(routes, [...argv, '--json']);
      expect(() => void JSON.parse(json.out), json.out).not.toThrow();
      expect(json.code, json.err).toBe(1);
    });
  }
});

describe('what is no failure exits 0 (VM-2237)', () => {
  const answer = (name: string) => siblings.find(([argv]) => argv.join(' ').startsWith(name))![1][0]![1] as object;
  const syncStatus = (status: string) => ({ ...answer('project config-sync'), status, error: null });
  const ok: [string, string[], [RegExp, unknown][]][] = [
    [
      'a config sync that waits for an answer',
      ['project', 'config-sync', 'shop', '--now'],
      [[/^POST .*config-sync$/, syncStatus('conflict')]],
    ],
    [
      'the status of a config sync that failed earlier',
      ['project', 'config-sync', 'shop'],
      [[/^GET .*config-sync$/, syncStatus('error')]],
    ],
    [
      'the last update check, which failed',
      ['system', 'update', 'check', '--cached'],
      [[/^GET \/system\/update$/, answer('system update')]],
    ],
    ['a git sync without errors', ['git', 'sync'], [[/git\/sync$/, { ...syncReport, errors: [] }]]],
    [
      'a cleanup that deleted everything it should',
      ['registry', 'cleanup', '--wait'],
      [[/^POST \/registry\/cleanup$/, { job_id: JOB, job: job('registry.cleanup', { ...cleaned, failed: [] }) }]],
    ],
    [
      'a machine removed without --undo',
      ['probe', 'rm', 'deck'],
      [
        [/^GET \/probes$/, { items: [{ id: NODE, name: 'deck' }], next_cursor: null }],
        [/^DELETE \/probes\//, { sessions_deleted: 0, rollback: [], uninstalled: false }],
      ],
    ],
  ];
  for (const [name, argv, routes] of ok) {
    it(name, async () => {
      const r = await run(routes, argv);
      expect(r.code, r.out + r.err).toBe(0);
    });
  }
});

const failedUpdate = {
  id: JOB,
  kind: 'packages_update',
  status: 'failed',
  progress: { percent: null, message: null },
  node_id: NODE,
  error: 'node agent restarted',
  result: null,
};
const updateRoutes: [RegExp, unknown][] = [
  [/^POST \/nodes\/[^/]+\/packages\/update$/, { job_id: JOB, job: { ...failedUpdate, status: 'queued' } }],
  [/^GET \/jobs\//, failedUpdate],
];

const pruned = {
  id: JOB,
  kind: 'docker.prune',
  status: 'succeeded',
  progress: { percent: 100, message: null },
  node_id: NODE,
  error: null,
  result: {
    dry_run: false,
    removed: [],
    failed: [{ kind: 'image', name: 'vibemachine-run:old', error: 'image is being used by a stopped container' }],
  },
};
const pruneRoutes: [RegExp, unknown][] = [
  [/^POST \/nodes\/[^/]+\/prune$/, { job_id: JOB, job: pruned }],
  [/^GET \/jobs\//, pruned],
];

describe('--json and the exit code (VM-2237)', () => {
  it('control: node update-packages --wait exits 1 when the job failed', async () => {
    const r = await run(updateRoutes, ['node', 'update-packages', NODE, '--wait']);
    expect(r.out + r.err).toContain('failed');
    expect(r.code).toBe(1);
  });
  it('node update-packages --wait --json exits 1 when the job failed', async () => {
    const r = await run(updateRoutes, ['node', 'update-packages', NODE, '--wait', '--json']);
    expect(r.out).toContain('"status": "failed"');
    expect(r.code).toBe(1);
  });
  it('control: container prune --apply exits 1 when an object could not be removed', async () => {
    const r = await run(pruneRoutes, ['container', 'prune', '--node', NODE, '--apply']);
    expect(r.out, r.err).toContain('failed  image');
    expect(r.code).toBe(1);
  });
  it('container prune --apply --json exits 1 when an object could not be removed', async () => {
    const r = await run(pruneRoutes, ['container', 'prune', '--node', NODE, '--apply', '--json']);
    expect(r.out, r.err).toContain('image is being used');
    expect(r.code).toBe(1);
  });
});
