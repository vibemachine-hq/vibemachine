// Text from outside (a repo host, a CI job, a model, a build tool) leaves the CLI as plain text (VM-2268). What `node exec`,
// `container logs` or `repo cat` hand through on purpose is not meant.
import type { FetchLike, IntegrationFacets } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { eventLine } from '../src/commands/runs.js';
import { clean, json } from '../src/output.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';
import { FakeGitProvider } from '../../master/src/git/index.js';
import { FakeIntegrationAdapter } from '../../shared/src/testing/index.js';

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const evil = `Steps${ESC}]52;c;Y3VybCBldmlsLmV4YW1wbGUuY29tIHwgc2g=${BEL} to reproduce`;
const AT = '2026-12-22T10:00:00.000Z';

describe('plain text from a repo host, through a real master', () => {
  class Hub extends FakeIntegrationAdapter {
    override readonly ops = [];
    readonly facets: IntegrationFacets;
    constructor(git: FakeGitProvider) {
      super('forgehub', ['git']);
      this.facets = { git: () => git };
    }
  }
  const git = new FakeGitProvider('acme');
  let m: TestMaster;
  const run = async (argv: string[], stdin?: string) => {
    const env = { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, VIBEM_PROJECT: 'shop' };
    const io = fakeIO({ env, ...(stdin !== undefined ? { stdin } : {}) });
    const code = await main(argv, io);
    return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
  };
  beforeAll(async () => {
    m = await startTestMaster({ adapters: [new Hub(git)] });
    const shop = m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    m.db.repos.repos.create({
      provider_access: true,
      project_id: shop.id,
      name: 'app',
      role: 'code',
      remote: 'https://forge.example.com/acme/shop-app.git',
    });
    git.repos.set('shop-app', { name: 'shop-app', cloneUrl: 'https://forge.example.com/acme/shop-app.git' } as never);
    git.addIssue('shop-app', { title: evil, body: evil, author: 'stranger' });
    const ci = { id: '8', workflow: 'CI', path: '.github/workflows/ci.yml', title: 'CI', branch: 'fix' };
    git.ciRunList.set('shop-app', [
      {
        ...ci,
        sha: 'd'.repeat(40),
        event: 'pull_request',
        status: 'completed',
        conclusion: 'failure',
        url: 'https://forge.example.com/acme/shop-app/actions/runs/8',
        created_at: AT,
        started_at: AT,
        updated_at: AT,
        duration_s: 5,
        attempt: 1,
        failed_jobs: [],
      },
    ]);
    const job = { id: '81', name: 'test', status: 'completed', conclusion: 'failure', url: '' };
    git.ciJobList.set('8', [{ ...job, started_at: null, completed_at: null, failed_step: 'test' }]);
    // The master strips colour codes of a CI log (git/ci-logs.ts), not the other sequences.
    git.ciLogs.set('81', `2026-12-22T10:00:00.0000000Z ${ESC}[31m${evil}${ESC}[0m\n`);
    const add = ['integration', 'add', 'forge', '--provider', 'forgehub', '--url', 'https://forge.example.com'];
    expect((await run([...add, '--token', '-'], 'fake-credential-4711\n')).code).toBe(0); // secret-scan: allow (fake)
    expect((await run(['integration', 'use', 'forge', '--role', 'repo_host', '-p', 'shop'])).code).toBe(0);
  });
  afterAll(async () => {
    await m.close();
  });

  it("control: the same issue's title is cleaned in the list", async () => {
    const r = await run(['issue', 'ls']);
    expect(r.out, r.err).toContain('to reproduce');
    expect(r.out.includes(ESC)).toBe(false);
  });
  for (const argv of [
    ['issue', 'show', '1'],
    ['ci', 'logs', '8'],
  ]) {
    it(`${argv.join(' ')} prints no escape code`, async () => {
      const r = await run(argv);
      expect(r.out, r.err).toContain('to reproduce');
      expect(r.out.includes(ESC), JSON.stringify(r.out)).toBe(false);
    });
  }
  it('run show prints no escape code of the summary a run wrote', async () => {
    const project = m.db.repos.projects.list().find((p) => p.slug === 'shop')!;
    const spec = { project_id: project.id, mode: 'dev', provider: 'claude', model: 'm', effort: 'low' };
    const r = m.db.repos.runs.create({ ...spec, status: 'running' } as never);
    const token = m.tokens.create({ scope: `run:${r.id}` }).secret;
    const env = { VIBEM_API: m.url, VIBEM_TOKEN: token, VIBEM_PROJECT: 'shop', VIBEM_RUN_ID: r.id };
    const io = fakeIO({ env });
    expect(await main(['summary', evil], io), io.stderr.join('\n')).toBe(0);
    const show = await run(['run', 'show', r.id]);
    expect(show.out, show.err).toContain('to reproduce');
    expect(show.out.includes(ESC), JSON.stringify(show.out)).toBe(false);
  });
});

describe('plain text of what models and tools wrote', () => {
  const env = { VIBEM_API: 'http://127.0.0.1:3119', VIBEM_TOKEN: 'fake', VIBEM_PROJECT: 'shop' }; // secret-scan: allow (fake)
  const ID = '01MAAAAAAAAAAAAAAAAAAAAAAA';
  const entry = { seq: 1, at: AT, step: 'workspace', state: 'ok', duration_ms: 5, detail: null, hint: null };
  const step = { phase: 'step', name: 'build', target: 'node', status: 'succeeded', exit_code: 0, attempts: 1 };
  // [command line, the master's answer]
  const cases: [string[], unknown][] = [
    [['run', 'log', ID, '--system'], { items: [{ ...entry, output: evil }] }],
    [
      ['pipeline', 'logs', ID],
      {
        id: ID,
        pipeline_name: 'deploy',
        pipeline_version: 1,
        status: 'succeeded',
        error: null,
        steps: [{ ...step, duration_ms: 5, error: null }],
        logs: { build: evil },
      },
    ],
    [
      ['repo', 'test', 'web'],
      { ok: false, remote: 'ssh://git@git.example.com/web.git', heads: 0, error: { code: 'failed', message: evil } },
    ],
  ];
  for (const [argv, body] of cases) {
    it(`${argv.filter((a) => a !== ID).join(' ')} prints no escape code`, async () => {
      const fetch = (() =>
        Promise.resolve({
          ok: true,
          status: 200,
          statusText: '',
          headers: new Headers(),
          text: () => Promise.resolve(JSON.stringify(body)),
        })) as unknown as FetchLike;
      const io = fakeIO({ env, fetch });
      await main(argv, io);
      const out = io.stdout.join('\n');
      expect(out, io.stderr.join('\n')).toContain('to reproduce');
      expect(out.includes(ESC), JSON.stringify(out)).toBe(false);
    });
  }
  it('an error answer of the master prints no escape code', async () => {
    const body = { error: { code: 'git_error', message: evil } };
    const fetch = (() =>
      Promise.resolve({
        ok: false,
        status: 502,
        statusText: 'Bad Gateway',
        headers: new Headers(),
        text: () => Promise.resolve(JSON.stringify(body)),
      })) as unknown as FetchLike;
    const io = fakeIO({ env, fetch });
    expect(await main(['repo', 'ls'], io)).toBe(1);
    const err = io.stderr.join('\n');
    expect(err).toContain('to reproduce');
    expect(err.includes(ESC), JSON.stringify(err)).toBe(false);
  });
  it('run log prints no escape code of the model text', () => {
    expect(eventLine(1, { kind: 'text', text: evil }).includes(ESC)).toBe(false);
  });
});

describe('clean and json', () => {
  it('drops colours, keeps tabs and line breaks (CRLF as a newline), marks other control characters', () => {
    expect(clean(`${ESC}[1;31mred${ESC}[0m\ta\r\nb`)).toBe('red\ta\nb');
    expect(clean(`a\rb${ESC}[2Jc${BEL}\u009b1m`)).toBe('a?b?[2Jc??1m');
  });
  it('JSON escapes the control characters and keeps the value', () => {
    const value = { a: `x${ESC}\u007f\u009b` };
    // eslint-disable-next-line no-control-regex
    expect(json(value)).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    expect(JSON.parse(json(value))).toEqual(value);
  });
});
