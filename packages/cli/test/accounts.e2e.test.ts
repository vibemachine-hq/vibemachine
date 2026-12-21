// `vibem account …` (task 41) against a real test master over HTTP.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeEach(async () => {
  m = await startTestMaster();
});
afterEach(async () => {
  await m.close();
});

const run = async (argv: string[], stdin?: string) => {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner }, ...(stdin !== undefined ? { stdin } : {}) });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
};

describe('vibem account', () => {
  it('adds vault and node-login accounts, lists, shows, sets and removes them', async () => {
    expect((await run(['secret', 'set', 'CLAUDE_SETUP_TOKEN'], 'sk-ant-oat01-testtoken\n')).code).toBe(0);
    const add = await run(['account', 'add', 'claude-main', '--provider', 'claude', '--secret', 'CLAUDE_SETUP_TOKEN']);
    expect(add).toMatchObject({ code: 0 });
    expect(add.out).toBe('created account claude-main (claude subscription, vault CLAUDE_SETUP_TOKEN)');
    expect((await run(['account', 'add', 'codex-pi', '--provider', 'codex', '--priority', '1'])).code).toBe(0);
    expect((await run(['account', 'add', 'x', '--provider', 'mistral'])).code).toBe(2);
    // Gemini and OpenRouter were removed (VM-1726).
    expect((await run(['account', 'add', 'g', '--provider', 'gemini'])).code).toBe(2);
    const bad = await run(['account', 'add', 'k', '--provider', 'codex', '--kind', 'api_key']);
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/needs `secret`/);

    const ls = await run(['account', 'ls']);
    expect(ls.out.split('\n')).toEqual([
      expect.stringMatching(/^claude-main {2}claude {2}subscription {2}prio 0 {2}ok {2}vault CLAUDE_SETUP_TOKEN$/),
      expect.stringMatching(/^codex-pi {2}codex {2}subscription {2}prio 1 {2}ok {2}node login$/),
    ]);
    const show = await run(['account', 'show', 'codex-pi']);
    expect(show.out).toMatch(/credential on: none/);
    expect(show.out).toMatch(/projects: all/);

    const set = await run(['account', 'set', 'claude-main', '--priority', '3', '--if-version', '1']);
    expect(set.out).toMatch(/^updated account claude-main \(v2, ok\)$/);
    expect((await run(['account', 'set', 'claude-main', '--priority', '4', '--if-version', '1'])).code).toBe(1);
    expect((await run(['account', 'set', 'claude-main', '--state', 'invalid'])).code).toBe(2);
    expect((await run(['account', 'set', 'claude-main'])).code).toBe(2);
    expect((await run(['account', 'set', 'claude-main', '--no-secret', '--state', 'ok'])).out).toMatch(/v3, ok/);
    expect((await run(['account', 'show', 'claude-main'])).out).toMatch(/credential: node login/);
    // Colour (VM-348): a palette index 0–63.
    expect((await run(['account', 'show', 'codex-pi'])).out).toMatch(/colour: 1/);
    expect((await run(['account', 'set', 'claude-main', '--color', '17'])).out).toMatch(/v4, ok/);
    expect((await run(['account', 'show', 'claude-main'])).out).toMatch(/colour: 17/);
    expect((await run(['account', 'set', 'claude-main', '--color', '64'])).code).toBe(2);
    // On/off switch (VM-739).
    expect((await run(['account', 'set', 'claude-main', '--disable'])).out).toMatch(/v5, disabled, ok/);
    expect((await run(['account', 'ls'])).out).toMatch(/claude-main .* disabled, ok/);
    expect((await run(['account', 'set', 'claude-main', '--disable', '--enable'])).code).toBe(2);
    expect((await run(['account', 'set', 'claude-main', '--enable'])).out).toMatch(/v6, ok\)$/);

    expect((await run(['account', 'rm', 'codex-pi'])).out).toBe('deleted account codex-pi');
    expect((await run(['account', 'ls', '--json'])).out).toContain('"claude-main"');
  });

  it('renames: the new name works at once, the old one with a hint; a taken name is refused (VM-46)', async () => {
    expect((await run(['account', 'add', 'claude-solo', '--provider', 'claude'])).code).toBe(0);
    expect((await run(['account', 'add', 'claude-other', '--provider', 'claude'])).code).toBe(0);
    const taken = await run(['account', 'set', 'claude-solo', '--name', 'claude-other']);
    expect(taken.code).toBe(1);
    expect(taken.err).toMatch(/already exists/);
    const r = await run(['account', 'set', 'claude-solo', '--name', 'claude-renamed']);
    expect(r).toMatchObject({ code: 0, err: '' });
    expect(r.out).toMatch(/^renamed account claude-solo → claude-renamed \(v2, ok\)$/);
    expect((await run(['account', 'show', 'claude-renamed'])).code).toBe(0);
    const old = await run(['account', 'show', 'claude-solo']);
    expect(old.code).toBe(0);
    expect(old.out).toMatch(/claude-renamed/);
    expect(old.err).toBe(
      'note: account claude-solo was renamed to claude-renamed; use the new name (the old one may stop working)',
    );
  });

  it('refresh: needs a node that can run the call (none connected → 409, exit 1)', async () => {
    expect((await run(['account', 'add', 'codex-r', '--provider', 'codex'])).code).toBe(0);
    const r = await run(['account', 'refresh', 'codex-r']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/no connected node holds a login of account codex-r/);
    expect((await run(['account', 'refresh'])).code).toBe(2);
  });

  it('check: a node login on no connected node has nothing to check (exit 0); JSON lists the checks (VM-2209)', async () => {
    expect((await run(['account', 'add', 'codex-c', '--provider', 'codex'])).code).toBe(0);
    const r = await run(['account', 'check', 'codex-c']);
    expect(r).toMatchObject({ code: 0 });
    expect(r.out).toMatch(/^Nothing to check for codex-c: no working vault credential and no connected node/);
    const json = await run(['account', 'check', 'codex-c', '--json']);
    expect(JSON.parse(json.out)).toMatchObject({ account: { name: 'codex-c' }, checks: [] });
    expect((await run(['account', 'check', 'nope'])).code).toBe(1);
    expect((await run(['account', 'check'])).code).toBe(2);
  });

  it('setup-token: start needs a node (409, exit 1); finish validates its flags; an unknown login is 404', async () => {
    const start = await run(['account', 'setup-token', 'start']);
    expect(start.code).toBe(1);
    expect(start.err).toMatch(/no connected node can run "Log in here"/);
    const login = '01JZ0000000000000000000001';
    expect((await run(['account', 'setup-token', 'finish', login, '--name', 'x'])).code).toBe(2);
    expect((await run(['account', 'setup-token', 'finish', login, '--code', 'a#b'])).code).toBe(2);
    const missing = await run(['account', 'setup-token', 'finish', login, '--code', 'a#b', '--name', 'claude-new']);
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(/not waiting/);
  });
});

describe('deprecated aliases of the integrations migration (VM-819)', () => {
  it('account add|rm and git provider ls print one deprecation line on stderr; kind-specific commands none', async () => {
    const add = await run(['account', 'add', 'alias-acc', '--provider', 'codex']);
    expect(add.code).toBe(0);
    expect(add.out).toBe('created account alias-acc (codex subscription, node login)');
    expect(add.err).toBe(
      'warning: deprecated: vibem account add — removed in v0.6.0 on or after 2027-02-04; use vibem integration add',
    );
    const ls = await run(['account', 'ls']);
    expect(ls.err).toBe('');
    const set = await run(['account', 'set', 'alias-acc', '--priority', '2']);
    expect(set.err).toBe('');
    const rm = await run(['account', 'rm', 'alias-acc']);
    expect(rm.code).toBe(0);
    expect(rm.err.split('\n')).toEqual([
      'warning: deprecated: vibem account rm — removed in v0.6.0 on or after 2027-02-04; use vibem integration rm',
    ]);
    const providers = await run(['git', 'provider', 'ls', '--json']);
    expect(providers.code).toBe(0);
    expect(JSON.parse(providers.out)).toHaveProperty('items');
    expect(providers.err.split('\n')).toEqual([
      'warning: deprecated: vibem git provider ls — removed in v0.6.0 on or after 2027-02-04; use vibem integration ls --kind git',
    ]);
    expect((await run(['help', 'git', 'provider', 'ls'])).out).toContain(
      '(deprecated: removed in v0.6.0, 2027-02-04; use vibem integration ls --kind git)',
    );
  });
});
