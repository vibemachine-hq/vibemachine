// `vibem integration ls|add|show|set|test|rm` (task VM-817) against a real test master with a fake adapter.
import { FakeIntegrationAdapter } from '@vibem/shared/testing';
import type { Run } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

const TOKEN = 'cli-integration-token-value-9921';
let m: TestMaster;
const adapter = new FakeIntegrationAdapter('fakehub', ['git', 'tracker']);
beforeEach(async () => {
  m = await startTestMaster({ adapters: [adapter, new FakeIntegrationAdapter('fakeai', ['ai'])] });
  m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
});
afterEach(async () => {
  await m.close();
});

const run = async (argv: string[], stdin?: string) => {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner }, ...(stdin !== undefined ? { stdin } : {}) });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
};

describe('vibem integration (VM-817)', () => {
  it('adds with a token from stdin, lists, shows, tests, changes and removes', async () => {
    // Never a value on the command line.
    expect((await run(['integration', 'add', 'hub', '--provider', 'fakehub', '--token', TOKEN])).code).toBe(2);
    const add = await run(
      [
        'integration',
        'add',
        'hub',
        '--provider',
        'fakehub',
        '--url',
        'https://hub.example.com',
        '--token',
        '-',
        '--setting',
        'org=acme',
        '--projects',
        'shop',
        '--test',
      ],
      `${TOKEN}\n`,
    );
    expect(add, add.err).toMatchObject({ code: 0 });
    expect(add.out).toContain('added fakehub integration hub (git, tracker)');
    expect(add.out).toContain('credential stored in vault as INTEGRATION_HUB_TOKEN');
    expect(add.out).toContain('ok version 1.0.0-fake');

    const ls = await run(['integration', 'ls']);
    expect(ls.out).toMatch(/^hub {2}fakehub {2}git,tracker {2}https:\/\/hub\.example\.com {2}ok {2}1 projects$/);
    // `--kind` (VM-1766): any of the integration's kinds.
    expect((await run(['integration', 'ls', '--kind', 'git'])).out).toMatch(/^hub {2}/);
    expect((await run(['integration', 'ls', '--kind', 'registry'])).out).toBe('');

    adapter.missing = { pull_requests: ['pull_requests: write'] };
    const test = await run(['integration', 'test', 'hub']);
    expect(test.code).toBe(0);
    expect(test.out).toContain('missing pull_requests: needs pull_requests: write');

    // A provider without a connection test (VM-2703): said in words, no failure.
    const box = ['integration', 'add', 'box', '--provider', 'ssh', '--url', 'https://box.example.com', '--test'];
    const untested = await run(box);
    expect(untested, untested.err).toMatchObject({ code: 0 });
    expect(untested.out).toContain('not tested: VibeMachine has no connection test for provider ssh yet');
    expect(untested.out).not.toContain('FAILED');

    const show = await run(['integration', 'show', 'hub']);
    expect(show.out).toMatch(/auth: token, vault INTEGRATION_HUB_TOKEN/);
    expect(show.out).toMatch(/projects: shop/);
    expect(show.out).toMatch(/pull_requests \(missing pull_requests: write\)/);

    const set = await run(['integration', 'set', 'hub', '--name', 'hub2', '--disable', '--projects', 'all']);
    expect(set, set.err).toMatchObject({ code: 0 });
    expect(set.out).toBe('hub2: version 2 (was hub)');
    expect((await run(['integration', 'show', 'hub'])).err).toMatch(/renamed to hub2/);
    expect((await run(['integration', 'set', 'hub2'])).code).toBe(2);

    const dry = await run(
      ['integration', 'add', 'draft', '--provider', 'fakehub', '--token', '-', '--dry-run'],
      'draft-token-value-7777\n',
    );
    expect(dry).toMatchObject({ code: 0 });
    expect((await run(['integration', 'ls', '--json'])).out).not.toContain('draft');

    const rm = await run(['integration', 'rm', 'hub2', '--delete-secret']);
    expect(rm.out).toBe('removed integration hub2\ndeleted secret INTEGRATION_HUB_TOKEN');
    for (const r of [add, ls, test, show, set, rm]) expect(r.out + r.err).not.toContain(TOKEN);
  });
});

describe('vibem integration --extra-secret (VM-1208)', () => {
  it('adds a further credential by purpose on set, keeping the method, the token and the other extras', async () => {
    expect((await run(['secret', 'set', 'APP_KEY_SECRET'], 'app-key-value-5512\n')).code).toBe(0);
    const add = await run(
      ['integration', 'add', 'gh', '--provider', 'fakehub', '--token', '-'],
      'gh-token-value-4411\n',
    );
    expect(add, add.err).toMatchObject({ code: 0 });
    const set = await run(['integration', 'set', 'gh', '--extra-secret', 'app_private_key=APP_KEY_SECRET']);
    expect(set, set.err).toMatchObject({ code: 0 });
    const shown = JSON.parse((await run(['integration', 'show', 'gh', '--json'])).out) as {
      auth: { method: string; secret: string; extra: Record<string, string> };
    };
    expect(shown.auth).toMatchObject({
      method: 'token',
      secret: 'INTEGRATION_GH_TOKEN',
      extra: { app_private_key: 'APP_KEY_SECRET' },
    });
    expect((await run(['integration', 'set', 'gh', '--extra-secret', 'app_private_key'])).code).toBe(2);
    await run(['integration', 'rm', 'gh', '--delete-secret']);
  });
});

describe('vibem integration add --preset (VM-829)', () => {
  it('codeberg fills in Forgejo and its URL: only the name and the token are asked for', async () => {
    const add = await run(['integration', 'add', 'codeberg', '--preset', 'codeberg', '--token', '-'], `${TOKEN}\n`);
    expect(add.code, add.err).toBe(0);
    expect(add.out).toMatch(/^added forgejo integration codeberg \(git, registry, tracker\)$/m);
    const show = await run(['integration', 'show', 'codeberg', '--json']);
    expect(JSON.parse(show.out)).toMatchObject({ provider: 'forgejo', url: 'https://codeberg.org' });
    expect(show.out).not.toContain(TOKEN);
    const unknown = await run(['integration', 'add', 'x', '--preset', 'nowhere', '--token', '-'], `${TOKEN}\n`);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toMatch(/unknown preset nowhere \(this master offers .*codeberg/);
    const clash = await run(['integration', 'add', 'x', '--preset', 'codeberg', '--provider', 'gitea'], '');
    expect(clash.code).toBe(2);
    expect((await run(['integration', 'rm', 'codeberg'])).code).toBe(0);
  });
});

describe('vibem integration --run-modes (VM-903)', () => {
  it('sets, shows and resets the run modes of an ai integration; other kinds refuse them', async () => {
    const add = await run(['integration', 'add', 'cheap', '--provider', 'fakeai', '--run-modes', 'chat,test']);
    expect(add, add.err).toMatchObject({ code: 0 });
    expect((await run(['integration', 'show', 'cheap'])).out).toMatch(/run modes: test, chat\n/);
    expect((await run(['integration', 'set', 'cheap', '--run-modes', 'default'])).code).toBe(0);
    expect((await run(['integration', 'show', 'cheap'])).out).toMatch(
      /run modes: chat, dev \(the provider's default\)/,
    );
    expect((await run(['integration', 'set', 'cheap', '--run-modes', 'dev,bogus'])).code).toBe(2);
    // Research and design tasks run as dev runs (VM-1904): the CLI no longer offers them.
    expect((await run(['integration', 'set', 'cheap', '--run-modes', 'research'])).code).toBe(2);
    expect((await run(['integration', 'add', 'gitish', '--provider', 'fakehub', '--run-modes', 'dev'])).err).toMatch(
      /ai integrations only/,
    );
  });
});

describe('vibem integration use|roles (VM-818)', () => {
  it('picks integrations per role for a project and as the global default, and shows them', async () => {
    for (const n of ['tracker-a', 'tracker-b']) {
      expect((await run(['integration', 'add', n, '--provider', 'fakehub'])).code).toBe(0);
    }
    const use = await run(['integration', 'use', 'tracker-a', '--role', 'repo_host', '--project', 'shop']);
    expect(use, use.err).toMatchObject({ code: 0, out: 'repo_host of project shop: tracker-a' });
    expect((await run(['integration', 'use', 'tracker-a', '--role', 'issue_sources', '--global'])).code).toBe(0);
    expect((await run(['integration', 'use', 'tracker-b', '--role', 'issue_sources', '-p', 'shop'])).out).toBe(
      'issue_sources of project shop: tracker-a, tracker-b',
    );
    const roles = await run(['integration', 'roles', '-p', 'shop']);
    expect(roles.out).toContain('repo_host  tracker-a  from project');
    expect(roles.out).toContain('issue_sources  tracker-a, tracker-b  from project');
    expect(roles.out).toContain('registry  —  not set');
    expect(
      (await run(['integration', 'use', 'tracker-a', '--role', 'issue_sources', '-p', 'shop', '--remove'])).code,
    ).toBe(0);
    expect((await run(['integration', 'roles', '-p', 'shop'])).out).toContain('issue_sources  tracker-b  from project');
    // Wrong kind: refused by the master.
    const bad = await run(['integration', 'use', 'tracker-a', '--role', 'notify', '-p', 'shop']);
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/not a notify integration/);
    expect((await run(['integration', 'use', 'tracker-a', '--role', 'nope', '-p', 'shop'])).code).toBe(2);
  });
});

describe('vibem integration smoke (VM-822)', () => {
  it('lists the secret names, skips providers without tokens and shows the last report', async () => {
    const names = await run(['integration', 'smoke', '--secrets', 'jira']);
    expect(names.out).toBe('jira        SMOKE_JIRA_SITE SMOKE_JIRA_EMAIL SMOKE_JIRA_TOKEN');
    expect((await run(['integration', 'smoke', 'myspace'])).code).toBe(2);

    const r = await run(['integration', 'smoke', 'github', 'telegram']);
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(r.out).toContain('skipped github      missing SMOKE_GITHUB_TOKEN');
    expect(r.out).toContain('0 ok, 0 failed, 2 skipped, 0 refused');
    expect(r.out).toContain('vibem secret set <NAME>');
    const item = m.db.repos.inbox
      .list({ status: 'open', type: 'owner_task' })
      .find((i) => i.dedup_key === 'live-smoke:tokens');
    expect(item?.title).toBe('Live smoke: 2 providers need test-account tokens');

    const last = await run(['integration', 'smoke', '--last', '--json']);
    expect(JSON.parse(last.out)).toMatchObject({
      skipped: 2,
      results: [{ provider: 'github' }, { provider: 'telegram' }],
    });
  });
});

// VM-1956: an owner-applied `integration set` from a session printed 'applied by the owner' and then crashed — the
// chat carries at most 4000 characters of the call's answer, so a long integration arrived cut to a string.
describe('vibem integration set as an owner_action (VM-1956)', () => {
  const CUT = `{"id":"x","name":"github-hq","settings":{${'"k":1,'.repeat(10)}…`;

  async function ownerApplied(scope: (run: Run) => { scope: string; name?: string }, mode: string, json = false) {
    expect(
      (await run(['integration', 'add', 'github-hq', '--provider', 'fakehub', '--token', '-'], `${TOKEN}\n`)).code,
    ).toBe(0);
    const project = m.db.repos.projects.list()[0]!;
    const session = m.db.repos.runs.create({
      project_id: project.id,
      mode,
      provider: 'claude',
      model: 'm',
      effort: 'low',
      status: 'running',
    } as never) as Run;
    const token = m.tokens.create(scope(session)).secret;
    const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: token, VIBEM_RUN_ID: session.id } });
    const sleep = io.sleep!;
    io.sleep = (ms) => {
      for (const r of m.db.repos.chatRequests.listByRun(session.id, ['pending'])) {
        // The owner applied it; the session gets the answer cut to a string.
        m.db.repos.chatRequests.resolve(r.id, {
          state: 'answered',
          answer: { decision: 'applied', status: 200, result: CUT },
          summary: 'applied',
          resolved_by: 'owner',
          delivered_to: session.id,
        });
      }
      return sleep(ms);
    };
    const argv = [
      'integration',
      'set',
      'github-hq',
      '--projects',
      'shop',
      '--why',
      'hq repos',
      '--approval-wait',
      '30',
    ];
    const code = await main(json ? [...argv, '--json'] : argv, io);
    return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
  }

  it('a controller session: the CLI reads the integration again, prints it and exits 0', async () => {
    const res = await ownerApplied((r) => ({ scope: `controller:${r.project_id}`, name: `run ${r.id}` }), 'controller');
    expect(res.code, res.err).toBe(0);
    expect(res.err).toMatch(/applied by the owner/);
    expect(res.out).toMatch(/^github-hq: version \d+/);
  });

  it('a session that may not read it back: a note instead of a crash, exit 0', async () => {
    const res = await ownerApplied((r) => ({ scope: `run:${r.id}` }), 'chat', true);
    expect(res.code, res.err).toBe(0);
    expect(res.err).not.toMatch(/toLowerCase/);
    expect(res.err).toMatch(/applied by the owner \(\S+\); its answer is longer than a chat carries/);
    expect(res.out).toBe('');
  });
});
